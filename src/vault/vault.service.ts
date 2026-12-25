import { Injectable } from "@nestjs/common";
import { Prisma, type KeyVault, type TrusteeKeyEscrow } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";
import { effectiveStatus } from "../elections/status.js";
import {
  ESCROW_FORMAT, type EscrowPutRequest, type EscrowResponse, type EscrowVerifiedRequest, type PasskeyWrap, type PhraseWrap, VAULT_FORMAT,
  type VaultPutRequest, type VaultResponse,
} from "./dto.js";

/** 결과를 공표하고 이만큼 지나면 보관분을 지운다. 부분 복호화와 증명은 게시판에 남으므로 비밀키는 다시 쓸 일이 없다. */
export const ESCROW_GRACE_MS = 30 * 24 * 3_600_000;

const json = (w: object) => ({ ...w }) as Prisma.InputJsonObject;
const passkeyOf = (e: TrusteeKeyEscrow) => (e.passkeyWrap as PasskeyWrap | null) ?? null;
const phraseOf = (e: TrusteeKeyEscrow) => e.phraseWrap as unknown as PhraseWrap;

/**
 * 개표 위원의 키 보관소. 서버는 암호문과 잠금 수단의 공개 정보만 받아 두고, 본인에게만 돌려준다.
 * 지키는 것: 맡겨 둔 보관분은 언제나 지금 등록된 수단 전부로 감싸져 있다(수단을 바꾸는 요청은 보관분 전부를 함께 바꿔야 받는다).
 */
/** 초안이면 새 키를 내면 되고, 개표를 마쳤거나 어떤 식으로든 끝난 선거면 키를 더 쓰지 않는다. 그 사이의 선거만 키가 꼭 있어야 한다. */
const KEY_NOT_NEEDED: ReadonlySet<string> = new Set(["DRAFT", "TALLIED", "PUBLISHED", "CONFIRMED", "CLOSED_UNOPENED", "CANCELLED", "INVALIDATED"]);
const keyStillNeeded = (status: string) => !KEY_NOT_NEEDED.has(status);

@Injectable()
export class VaultService {
  constructor(private readonly prisma: PrismaService, private readonly audit: AuditService, private readonly clock: Clock) {}

  /** 같은 사람의 보관소 변경을 한 줄로 세운다 */
  private async lockUser(tx: Tx, userId: string) {
    await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${userId} FOR UPDATE`;
  }

  /** 더 쓸 일이 없는 보관분을 지운다: 미개표 종결·취소된 선거, 공표하고 30일이 지난 선거. */
  async purge(): Promise<number> {
    const cutoff = new Date(this.clock.now().getTime() - ESCROW_GRACE_MS);
    const where: Prisma.TrusteeKeyEscrowWhereInput = {
      trustee: {
        election: {
          OR: [
            { status: { in: ["CLOSED_UNOPENED", "CANCELLED"] } },
            { status: { in: ["PUBLISHED", "CONFIRMED"] }, result: { publishedAt: { lt: cutoff } } },
          ],
        },
      },
    };
    if ((await this.prisma.trusteeKeyEscrow.count({ where })) === 0) return 0;
    return this.prisma.$transaction(async (tx) => {
      const { count } = await tx.trusteeKeyEscrow.deleteMany({ where });
      if (count > 0) await this.audit.append({ actorId: null, action: "keyvault.escrow.purge", resourceType: "KEY_VAULT", detail: { count } }, tx);
      return count;
    });
  }

  private async view(db: Tx | PrismaService, userId: string): Promise<VaultResponse> {
    const [v, rows] = await Promise.all([
      db.keyVault.findUnique({ where: { userId } }),
      db.trusteeKeyEscrow.findMany({
        where: { userId },
        orderBy: { createdAt: "asc" },
        include: { trustee: { select: { index: true, publicKey: true, election: { select: { title: true, status: true, opensAt: true, closesAt: true } } } } },
      }),
    ]);
    const now = this.clock.now();
    return {
      format: VAULT_FORMAT,
      passkey: v?.passkeyCredentialId && v.passkeyPrfSalt && v.passkeySetAt
        ? { credentialId: v.passkeyCredentialId, prfSalt: v.passkeyPrfSalt, gen: v.passkeyGen, setAt: v.passkeySetAt }
        : null,
      phrase: v ? { publicKey: v.phrasePublicKey, tag: v.phraseTag, gen: v.phraseGen, setAt: v.phraseSetAt } : null,
      escrows: rows.map((r) => ({
        electionId: r.electionId, title: r.trustee.election.title, status: effectiveStatus(r.trustee.election, now),
        index: r.trustee.index, h: r.publicKey, registered: r.trustee.publicKey === r.publicKey,
        passkey: r.passkeyWrap !== null, passkeyVerifiedAt: r.passkeyVerifiedAt, phraseVerifiedAt: r.phraseVerifiedAt, updatedAt: r.updatedAt,
      })),
    };
  }

  /** 내 보관소의 상태. 암호문은 들어 있지 않다. */
  async get(user: RequestUser): Promise<VaultResponse> {
    await this.purge();
    return this.view(this.prisma, user.id);
  }

  private checkExpect(v: KeyVault | null, expect: { passkeyGen: number; phraseGen: number }) {
    if ((v?.passkeyGen ?? 0) !== expect.passkeyGen || (v?.phraseGen ?? 0) !== expect.phraseGen)
      throw conflict("VAULT_CHANGED", "보관소가 다른 곳에서 바뀌었습니다. 새로 고친 뒤 다시 해 주세요.");
  }

  /**
   * 잠금 수단을 처음 등록하거나 바꾼다. 바꾸는 수단으로 다시 감싼 보관분을 전부 함께 내야 한다.
   * 하나라도 빠지면 아무것도 바꾸지 않는다(어느 수단으로도 못 여는 보관분이 생기지 않게).
   */
  async put(user: RequestUser, body: VaultPutRequest): Promise<VaultResponse> {
    await this.purge();
    return this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, user.id);
      const v = await tx.keyVault.findUnique({ where: { userId: user.id } });
      this.checkExpect(v, body.expect);
      if (!body.passkey && !body.phrase) throw badRequest("바꿀 잠금 수단이 없습니다.", "NOTHING_TO_CHANGE");
      if (!v && !body.phrase) throw badRequest("복구 문구는 꼭 있어야 합니다.", "PHRASE_REQUIRED");
      const hadPasskey = !!v?.passkeyCredentialId;
      const hasPasskey = hadPasskey || !!body.passkey;
      if (hasPasskey && !body.phraseTag) throw badRequest("복구 문구 공개키의 인증값이 필요합니다.", "PHRASE_TAG_REQUIRED");
      if (!hasPasskey && body.phraseTag) throw badRequest("패스키가 없으면 인증값을 둘 수 없습니다.", "PHRASE_TAG_REQUIRED");

      const rows = await tx.trusteeKeyEscrow.findMany({ where: { userId: user.id } });
      const key = (electionId: string, h: string) => `${electionId}/${h}`;
      const given = new Map(body.escrows.map((e) => [key(e.electionId, e.h), e]));
      const complete =
        given.size === body.escrows.length && given.size === rows.length &&
        rows.every((r) => {
          const g = given.get(key(r.electionId, r.publicKey));
          return !!g && !!g.passkey === !!body.passkey && !!g.phrase === !!body.phrase;
        });
      if (!complete) {
        await this.audit.append({
          actorId: user.id, action: "keyvault.put.denied", resourceType: "KEY_VAULT", resourceId: user.id,
          detail: { reason: "REWRAP_INCOMPLETE", stored: rows.length, given: body.escrows.length },
        });
        throw unprocessable("REWRAP_INCOMPLETE", "맡겨 둔 키를 전부 새 수단으로 다시 감싸서 내야 합니다. 새로 고친 뒤 다시 해 주세요.");
      }
      for (const r of rows) {
        const g = given.get(key(r.electionId, r.publicKey))!;
        await tx.trusteeKeyEscrow.update({
          where: { id: r.id },
          data: {
            ...(g.passkey ? { passkeyWrap: json(g.passkey), passkeyVerifiedAt: null } : {}),
            ...(g.phrase ? { phraseWrap: json(g.phrase), phraseVerifiedAt: null } : {}),
          },
        });
      }
      const now = this.clock.now();
      const passkey = body.passkey
        ? { passkeyCredentialId: body.passkey.credentialId, passkeyPrfSalt: body.passkey.prfSalt, passkeyGen: (v?.passkeyGen ?? 0) + 1, passkeySetAt: now }
        : {};
      const phrase = body.phrase ? { phrasePublicKey: body.phrase.publicKey, phraseGen: (v?.phraseGen ?? 0) + 1, phraseSetAt: now } : {};
      const phraseTag = body.phraseTag ?? null;
      if (v) await tx.keyVault.update({ where: { userId: user.id }, data: { ...passkey, ...phrase, phraseTag } });
      else await tx.keyVault.create({ data: { userId: user.id, ...passkey, phrasePublicKey: body.phrase!.publicKey, phraseGen: 1, phraseSetAt: now, phraseTag } });
      if (body.passkey)
        await this.audit.append({
          actorId: user.id, action: hadPasskey ? "keyvault.passkey.replace" : "keyvault.passkey.set", resourceType: "KEY_VAULT", resourceId: user.id,
          detail: { gen: (v?.passkeyGen ?? 0) + 1, escrows: rows.length },
        }, tx);
      if (body.phrase)
        await this.audit.append({
          actorId: user.id, action: v ? "keyvault.phrase.replace" : "keyvault.phrase.set", resourceType: "KEY_VAULT", resourceId: user.id,
          detail: { gen: (v?.phraseGen ?? 0) + 1, escrows: rows.length },
        }, tx);
      return this.view(tx, user.id);
    });
  }

  /**
   * 보관소를 비우고 처음부터 다시 만들게 한다. 복구 문구를 잃어버려 아무것도 못 하게 된 사람을 위한 길이다.
   * 확정됐지만 아직 개표가 끝나지 않은 선거의 키가 하나라도 맡겨져 있으면 거부한다(그 키는 다시 만들 수 없다).
   * 개표를 마쳤거나 공표, 미개표 종결, 취소로 끝난 선거의 키는 더 쓸 일이 없으므로 함께 지운다.
   * 초안 선거에 이미 낸 공개키는 함께 거둔다: 짝이 되는 비밀키를 더는 열 수 없으므로 새 키를 내야 한다.
   */
  async reset(user: RequestUser): Promise<VaultResponse> {
    await this.purge();
    return this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, user.id);
      const v = await tx.keyVault.findUnique({ where: { userId: user.id } });
      const rows = await tx.trusteeKeyEscrow.findMany({
        where: { userId: user.id },
        include: { trustee: { select: { id: true, publicKey: true, election: { select: { id: true, status: true } } } } },
      });
      if (!v && rows.length === 0) return this.view(tx, user.id);
      const held = rows.filter((r) => keyStillNeeded(r.trustee.election.status));
      if (held.length > 0) {
        await this.audit.append({
          actorId: user.id, action: "keyvault.reset.denied", resourceType: "KEY_VAULT", resourceId: user.id,
          detail: { reason: "VAULT_IN_USE", elections: new Set(held.map((r) => r.electionId)).size },
        });
        throw conflict("VAULT_IN_USE", "아직 개표가 끝나지 않은 선거의 키가 맡겨져 있어 보관소를 비울 수 없습니다. 그 선거가 끝난 뒤에 다시 해 주세요.");
      }
      const withdrawn = [...new Set(rows.filter((r) => r.trustee.election.status === "DRAFT" && r.trustee.publicKey === r.publicKey).map((r) => r.trustee.id))];
      // 선거 행을 잠그고 초안인지 다시 본다(그 사이 확정됐으면 물러난다)
      for (const id of [...new Set(rows.map((r) => r.electionId))].sort()) {
        const [e] = await tx.$queryRaw<{ status: string }[]>`SELECT "status" FROM "Election" WHERE "id" = ${id} FOR UPDATE`;
        if (e && keyStillNeeded(e.status)) throw conflict("VAULT_IN_USE", "아직 개표가 끝나지 않은 선거의 키가 맡겨져 있어 보관소를 비울 수 없습니다. 그 선거가 끝난 뒤에 다시 해 주세요.");
      }
      if (withdrawn.length > 0)
        await tx.trustee.updateMany({ where: { id: { in: withdrawn } }, data: { publicKey: null, keyProof: Prisma.DbNull, keySubmittedAt: null } });
      await tx.trusteeKeyEscrow.deleteMany({ where: { userId: user.id } });
      await tx.keyVault.deleteMany({ where: { userId: user.id } });
      await this.audit.append({
        actorId: user.id, action: "keyvault.reset", resourceType: "KEY_VAULT", resourceId: user.id,
        detail: { escrows: rows.length, keysWithdrawn: withdrawn.length, hadPasskey: !!v?.passkeyCredentialId },
      }, tx);
      return this.view(tx, user.id);
    });
  }

  private dto(r: TrusteeKeyEscrow, index: number): EscrowResponse {
    return {
      format: ESCROW_FORMAT, electionId: r.electionId, index, h: r.publicKey, passkey: passkeyOf(r), phrase: phraseOf(r),
      passkeyVerifiedAt: r.passkeyVerifiedAt, phraseVerifiedAt: r.phraseVerifiedAt, updatedAt: r.updatedAt,
    };
  }

  /** 내 보관분 전부(암호문 포함). 잠금 수단을 바꿀 때 한 번에 다시 감싸려고 읽는다. */
  async allEscrows(user: RequestUser): Promise<EscrowResponse[]> {
    await this.purge();
    const rows = await this.prisma.trusteeKeyEscrow.findMany({ where: { userId: user.id }, orderBy: { createdAt: "asc" }, include: { trustee: { select: { index: true } } } });
    if (rows.length > 0)
      await this.audit.append({ actorId: user.id, action: "keyvault.escrows.read", resourceType: "KEY_VAULT", resourceId: user.id, detail: { count: rows.length } });
    return rows.map((r) => this.dto(r, r.trustee.index));
  }

  /** 이 선거의 위원 본인인지 확인한다. 아니면 거부를 기록한다. 관리 권한은 보지 않는다. */
  private async trusteeOf(db: Tx | PrismaService, user: RequestUser, electionId: string, action: string) {
    const e = await db.election.findUnique({ where: { id: electionId }, select: { id: true, status: true } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const t = await db.trustee.findUnique({ where: { electionId_userId: { electionId, userId: user.id } } });
    if (!t) {
      await this.audit.append({ actorId: user.id, action: `${action}.denied`, resourceType: "ELECTION", resourceId: electionId, detail: { reason: "NOT_TRUSTEE" } });
      throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
    }
    return { e, t };
  }

  /**
   * 암호화한 비밀키를 맡긴다.
   * 초안일 때는 덮어쓸 수 있다. 확정된 뒤에는 읽기만 된다. 다만 보관분이 아예 없으면, 등록된 공개키의 키를 한 번 넣는 것은 받는다
   * (파일로 보관하던 위원이 옮겨 올 수 있게). 있는 것을 덮어쓰는 일은 없다.
   */
  async putEscrow(user: RequestUser, electionId: string, body: EscrowPutRequest): Promise<EscrowResponse> {
    await this.trusteeOf(this.prisma, user, electionId, "election.trustee.escrow.put");
    return this.prisma.$transaction(async (tx) => {
      await this.lockUser(tx, user.id);
      const rows = await tx.$queryRaw<{ status: string }[]>`SELECT "status"::text AS "status" FROM "Election" WHERE "id" = ${electionId} FOR UPDATE`;
      if (rows.length === 0) throw notFound("선거를 찾을 수 없습니다.");
      const t = await tx.trustee.findUnique({ where: { electionId_userId: { electionId, userId: user.id } } });
      if (!t) throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
      const v = await tx.keyVault.findUnique({ where: { userId: user.id } });
      if (!v) throw conflict("VAULT_NOT_SET", "먼저 키 보관을 준비해 주세요.");
      this.checkExpect(v, body.expect);
      if (!!v.passkeyCredentialId !== !!body.passkey)
        throw badRequest("등록된 잠금 수단 전부로 감싸서 내야 합니다.", "WRAP_MISMATCH");

      const draft = rows[0].status === "DRAFT";
      const existing = await tx.trusteeKeyEscrow.findMany({ where: { trusteeId: t.id } });
      if (!draft) {
        if (["PUBLISHED", "CONFIRMED", "CLOSED_UNOPENED", "CANCELLED"].includes(rows[0].status) || existing.length > 0)
          throw conflict("ESCROW_READ_ONLY", "확정된 선거의 보관분은 바꿀 수 없습니다.");
        if (t.publicKey !== body.h) throw conflict("ESCROW_KEY_MISMATCH", "이 선거에 등록된 공개키의 키만 맡길 수 있습니다.");
      }
      const data = { passkeyWrap: body.passkey ? json(body.passkey) : undefined, phraseWrap: json(body.phrase), passkeyVerifiedAt: null, phraseVerifiedAt: null };
      const saved = await tx.trusteeKeyEscrow.upsert({
        where: { trusteeId_publicKey: { trusteeId: t.id, publicKey: body.h } },
        create: { trusteeId: t.id, userId: user.id, electionId, publicKey: body.h, ...data },
        update: data,
      });
      // 등록된 공개키의 것과 방금 낸 것만 남긴다
      await tx.trusteeKeyEscrow.deleteMany({ where: { trusteeId: t.id, publicKey: { notIn: [body.h, ...(t.publicKey ? [t.publicKey] : [])] } } });
      await this.audit.append({
        actorId: user.id, action: "election.trustee.escrow.put", resourceType: "ELECTION", resourceId: electionId,
        detail: { index: t.index, h: body.h, factors: body.passkey ? ["passkey", "phrase"] : ["phrase"], replaced: existing.some((r) => r.publicKey === body.h) },
      }, tx);
      return this.dto(saved, t.index);
    });
  }

  private async find(trustee: { id: string; publicKey: string | null }, h?: string): Promise<TrusteeKeyEscrow> {
    const want = h ?? trustee.publicKey;
    const row = want
      ? await this.prisma.trusteeKeyEscrow.findUnique({ where: { trusteeId_publicKey: { trusteeId: trustee.id, publicKey: want } } })
      : await this.prisma.trusteeKeyEscrow.findFirst({ where: { trusteeId: trustee.id }, orderBy: { updatedAt: "desc" } });
    if (!row) throw new ApiError(404, "ESCROW_NOT_FOUND", "맡겨 둔 키가 없습니다.");
    return row;
  }

  /** 맡겨 둔 암호문을 본인에게 돌려준다. h 를 주지 않으면 등록된 공개키의 것을 준다. */
  async getEscrow(user: RequestUser, electionId: string, h?: string): Promise<EscrowResponse> {
    await this.purge();
    const { t } = await this.trusteeOf(this.prisma, user, electionId, "election.trustee.escrow.read");
    const row = await this.find(t, h);
    await this.audit.append({ actorId: user.id, action: "election.trustee.escrow.read", resourceType: "ELECTION", resourceId: electionId, detail: { index: t.index, h: row.publicKey } });
    return this.dto(row, t.index);
  }

  /** 본인이 보관분을 실제로 풀어 공개키와 맞춰 봤다고 알린다. 서버는 시각만 적는다. */
  async verified(user: RequestUser, electionId: string, body: EscrowVerifiedRequest): Promise<EscrowResponse> {
    const { t } = await this.trusteeOf(this.prisma, user, electionId, "election.trustee.escrow.verified");
    const row = await this.find(t, body.h);
    if (body.factor === "passkey" && row.passkeyWrap === null) throw badRequest("패스키로 감싼 보관분이 없습니다.", "WRAP_MISMATCH");
    const now = this.clock.now();
    return this.prisma.$transaction(async (tx) => {
      const saved = await tx.trusteeKeyEscrow.update({
        where: { id: row.id },
        data: body.factor === "passkey" ? { passkeyVerifiedAt: now } : { phraseVerifiedAt: now },
      });
      await this.audit.append({
        actorId: user.id, action: "election.trustee.escrow.verified", resourceType: "ELECTION", resourceId: electionId,
        detail: { index: t.index, h: row.publicKey, factor: body.factor },
      }, tx);
      return this.dto(saved, t.index);
    });
  }
}
