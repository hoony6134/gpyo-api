import { Injectable } from "@nestjs/common";
import { type Election, Prisma } from "@prisma/client";
import { electionKey, type ElectionJson, ristretto, scheme, token as blindToken, trusteeCtx } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { BoxClient } from "../box/box-client.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { badRequest, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { isForeignKeyViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { ELECTION_MANAGE_PERMISSIONS } from "../rbac/permissions.js";
import { grantAllows, RbacService } from "../rbac/rbac.service.js";
import { contentHash } from "../rosters/roster-parser.js";
import type {
  ContestInput, CreateElectionRequest, ElectionAdminView, ElectionDetail, ElectionListItem, PatchElectionRequest, TrusteeKeyRequest,
} from "./dto.js";
import { sealIssuerSecret } from "./issuer-key.js";
import { checkOptionDetail, materialsOf } from "./materials.js";
import { openRosterHash, turnoutCounts } from "./open-electorate.js";
import { WIN_RULE_KINDS, WIN_SUBJECTS } from "./outcome.js";
import { checkBallotSize, contestJson, orderedContest, rankedSettings } from "./ranked.js";
import { APPROVAL_KINDS, effectiveStatus, MAX_APPROVERS, parseMilestones, quorumOf, type Rules } from "./status.js";

/** 선거인이 이보다 적으면 실시간 투표율을 고를 수 없고, 투표율 페이지에서 인원수를 감춘다 (DESIGN 8.7). */
export const SMALL_ELECTORATE = 30;

const S = scheme(ristretto);
const TX_LONG = { timeout: 60_000, maxWait: 15_000 };

/** DB(jsonb)에서 읽으면 키 순서가 바뀌므로, 밖으로 내보낼 때는 항상 같은 순서로 다시 만든다. */
export function orderedElectionJson(j: ElectionJson): ElectionJson {
  return {
    id: j.id,
    title: j.title,
    contests: j.contests.map(orderedContest),
    issuerKey: { n: j.issuerKey.n, e: j.issuerKey.e },
    trustees: j.trustees.map((t) => ({ h: t.h, pok: { c: t.pok.c, z: t.pok.z } })),
    allowRevote: j.allowRevote,
  };
}

export const electionJsonOf = (e: Pick<Election, "electionJson">): ElectionJson | null =>
  e.electionJson ? orderedElectionJson(e.electionJson as unknown as ElectionJson) : null;

export const extensionDto = (x: { round: number; startsAt: Date; endsAt: Date; reason: string | null; createdAt: Date }) => ({
  round: x.round, previousClosesAt: x.startsAt, closesAt: x.endsAt, reason: x.reason, decidedAt: x.createdAt,
});

const notDraft = () => conflict("ELECTION_NOT_DRAFT", "확정된 선거는 바꿀 수 없습니다.");
/** 명단을 확인한 뒤 저장하기 전에 그 명단이 삭제된 경우. 지워진 명단을 가리키는 선거는 만들어지지 않는다. */
const rosterGone = (e: unknown): never => {
  throw isForeignKeyViolation(e) ? notFound("명단 버전을 찾을 수 없습니다.") : e;
};

@Injectable()
export class ElectionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly box: BoxClient,
  ) {}

  /** 선거 행을 잠그고 읽는다. 설정 변경·확정·종료·개표가 서로 끼어들지 못하게 한다. */
  async lock(tx: Tx, id: string): Promise<Election> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Election" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) throw notFound("선거를 찾을 수 없습니다.");
    return tx.election.findUniqueOrThrow({ where: { id } });
  }

  // ── 초안 ──

  private checkWindow(opensAt: Date, closesAt: Date) {
    if (!(opensAt < closesAt)) throw badRequest("종료 시각은 시작 시각보다 뒤여야 합니다.", "INVALID_WINDOW");
  }

  /** 행위별 승인자 수. 아는 행위에 1~5 의 정수만, countProposer 는 참·거짓만 받는다. */
  private approvalRulesOf(raw: Record<string, unknown> | undefined): Prisma.InputJsonObject | undefined {
    if (raw === undefined) return undefined;
    const out: Record<string, number | boolean> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === "countProposer" && typeof v === "boolean") out[k] = v;
      else if ((APPROVAL_KINDS as readonly string[]).includes(k) && typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_APPROVERS) out[k] = v;
      else throw badRequest(`다자 승인 설정이 올바르지 않습니다: ${k.slice(0, 40)}. 승인자 수는 1명부터 ${MAX_APPROVERS}명까지입니다.`, "INVALID_APPROVAL_RULES");
    }
    return out;
  }

  private contestRows(contests: ContestInput[]) {
    const rows = contests.map((c, order) => {
      const options = c.options ?? (c.type === "YES_NO" ? [{ label: "찬성" }, { label: "반대" }] : []);
      if (c.winRule !== undefined) {
        const { kind, subject, ...rest } = c.winRule;
        const ok = (WIN_RULE_KINDS as readonly unknown[]).includes(kind) && (subject === undefined || (WIN_SUBJECTS as readonly unknown[]).includes(subject));
        if (!ok || Object.keys(rest).length > 0) throw badRequest("당선·가결 기준이 올바르지 않습니다.", "INVALID_WIN_RULE");
      }
      if (options.length < 2) throw badRequest("문항마다 선택지가 둘 이상 있어야 합니다.", "INVALID_CONTEST");
      const numbers = options.map((o) => o.number).filter((n) => n !== undefined);
      if (new Set(numbers).size !== numbers.length) throw badRequest("한 문항 안에서 기호가 겹칩니다.", "INVALID_CONTEST");
      if (c.type === "RANKED" && c.winRule !== undefined) throw badRequest("순위 선택 문항의 당선 기준은 순위 설정(ranked)으로 정합니다.", "INVALID_WIN_RULE");
      if (c.type !== "RANKED" && c.ranked !== undefined) throw badRequest("순위 설정은 순위 선택 문항에만 둘 수 있습니다.", "INVALID_CONTEST");
      const ranked = c.type === "RANKED" ? rankedSettings(c.ranked, options.map((o) => o.label)) : undefined;
      return {
        title: c.title,
        type: c.type,
        order,
        winRule: (c.winRule ?? undefined) as Prisma.InputJsonObject | undefined,
        ranked: ranked as Prisma.InputJsonObject | undefined,
        options: {
          create: options.map((o, i) => ({
            order: i, number: o.number ?? null, label: o.label,
            detail: checkOptionDetail(o.detail, o.label) as Prisma.InputJsonObject | undefined,
          })),
        },
      };
    });
    checkBallotSize(rows.map((r) => contestJson({ title: r.title, type: r.type, ranked: r.ranked, options: r.options.create })));
    return rows;
  }

  /** 명단 버전이 이 조직의 것이고, 사용자가 그 명단을 선거 대상으로 지정할 권한(group.use)이 있는지 */
  private async checkGroupVersion(userId: string, orgId: string, groupVersionId: string) {
    const v = await this.prisma.groupVersion.findUnique({ where: { id: groupVersionId }, include: { group: true } });
    if (!v || v.group.orgId !== orgId) throw notFound("명단 버전을 찾을 수 없습니다.");
    await this.rbac.require(userId, "group.use", { type: "GROUP", id: v.groupId });
  }

  /** 규칙 가운데 서버가 읽는 값의 모양을 검사한다. 마일스톤은 낮은 것부터 정리해 저장한다. */
  private rulesOf(rules: Record<string, unknown>): Prisma.InputJsonObject {
    if (!("milestones" in rules)) return rules as Prisma.InputJsonObject;
    try {
      return { ...rules, milestones: parseMilestones(rules.milestones) } as Prisma.InputJsonObject;
    } catch (err) {
      throw badRequest((err as Error).message, "INVALID_MILESTONES");
    }
  }

  async create(user: RequestUser, orgRef: string, body: CreateElectionRequest) {
    const org = await this.rbac.findOrg(orgRef);
    const rules = this.rulesOf(body.rules as Record<string, unknown>);
    const opensAt = new Date(body.opensAt);
    const closesAt = new Date(body.closesAt);
    this.checkWindow(opensAt, closesAt);
    const approvalRules = this.approvalRulesOf(body.approvalRules);
    // 명부 없는 선거(로그인한 모든 사용자)는 명단을 붙이지 않는다. 분모는 관리자가 적는 전체 학생 수다.
    const openMode = body.electorateMode === "OPEN";
    const groupVersionId = openMode ? null : body.groupVersionId ?? null;
    if (!openMode) {
      if (!groupVersionId) throw badRequest("선거인 명부로 쓸 명단을 골라 주세요.", "VALIDATION_FAILED");
      await this.checkGroupVersion(user.id, org.id, groupVersionId);
    }
    const contests = this.contestRows(body.contests);
    return this.prisma.$transaction(async (tx) => {
      const e = await tx.election.create({
        data: {
          orgId: org.id, title: body.title, opensAt, closesAt, rules,
          groupVersionId, categoryFilter: openMode ? null : body.categoryFilter || null,
          electorateMode: openMode ? "OPEN" : "ROSTER",
          electorateTotal: body.electorateTotal ?? null, electorateNote: body.electorateNote?.trim() || null,
          turnoutVisibility: body.turnoutVisibility, turnoutRefreshMin: body.turnoutRefreshMin, ballotType: body.ballotType,
          ...(approvalRules ? { approvalRules } : {}),
          createdById: user.id, contests: { create: contests },
        },
      });
      await this.audit.append({ actorId: user.id, action: "election.create", resourceType: "ELECTION", resourceId: e.id, detail: { orgId: org.id } }, tx);
      return { id: e.id, status: e.status as string };
    }).catch(rosterGone);
  }

  async patch(user: RequestUser, id: string, body: PatchElectionRequest) {
    const approvalRules = this.approvalRulesOf(body.approvalRules);
    const rules = body.rules ? this.rulesOf(body.rules as Record<string, unknown>) : undefined;
    const contests = body.contests ? this.contestRows(body.contests) : null;
    const current = await this.prisma.election.findUnique({ where: { id }, select: { orgId: true } });
    if (!current) throw notFound("선거를 찾을 수 없습니다.");
    if (body.groupVersionId && body.electorateMode !== "OPEN") await this.checkGroupVersion(user.id, current.orgId, body.groupVersionId);
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      const opensAt = body.opensAt ? new Date(body.opensAt) : e.opensAt;
      const closesAt = body.closesAt ? new Date(body.closesAt) : e.closesAt;
      this.checkWindow(opensAt, closesAt);
      // 명부 없는 선거로 바꾸면 지정한 명단을 떼고 미리 떠 둔 명부도 버린다
      const openMode = (body.electorateMode ?? e.electorateMode) === "OPEN";
      // 명단이나 분류 조건을 바꾸면 미리 떠 둔 명부는 버린다. 확정할 때 새 명단에서 다시 뜬다.
      const categoryFilter = body.categoryFilter === undefined ? e.categoryFilter : body.categoryFilter || null;
      const dropSnapshot = e.electorateTakenAt !== null
        && (openMode || (body.groupVersionId ?? e.groupVersionId) !== e.groupVersionId || categoryFilter !== e.categoryFilter);
      if (dropSnapshot) await tx.electorateEntry.deleteMany({ where: { electionId: id } });
      if (contests) {
        await tx.option.deleteMany({ where: { contest: { electionId: id } } });
        await tx.contest.deleteMany({ where: { electionId: id } });
      }
      await tx.election.update({
        where: { id },
        data: {
          title: body.title, opensAt, closesAt,
          rules,
          groupVersionId: openMode ? null : body.groupVersionId,
          categoryFilter: openMode ? null : body.categoryFilter === undefined ? undefined : body.categoryFilter || null,
          electorateMode: body.electorateMode,
          electorateTotal: body.electorateTotal,
          electorateNote: body.electorateNote === undefined ? undefined : body.electorateNote?.trim() || null,
          turnoutVisibility: body.turnoutVisibility, turnoutRefreshMin: body.turnoutRefreshMin,
          ballotType: body.ballotType, approvalRules,
          ...(dropSnapshot ? { electorateTakenAt: null } : {}),
          ...(contests ? { contests: { create: contests } } : {}),
        },
      });
      await this.audit.append({
        actorId: user.id, action: "election.edit", resourceType: "ELECTION", resourceId: id,
        detail: { fields: Object.keys(body).filter((k) => (body as Record<string, unknown>)[k] !== undefined).sort(), ...(dropSnapshot ? { electorateSnapshotDropped: true } : {}) },
      }, tx);
      return { id, status: "DRAFT" };
    }).catch(rosterGone);
  }

  /** 개표 위원 지정. 순서가 위원 번호가 된다. 다시 지정하면 이미 낸 공개키는 지워진다(번호가 증명의 문맥에 들어가므로). */
  async setTrustees(user: RequestUser, id: string, userIds: string[]) {
    const found = await this.prisma.user.findMany({ where: { id: { in: userIds } }, select: { id: true } });
    if (found.length !== userIds.length) throw notFound("사용자를 찾을 수 없습니다. 한 번 이상 로그인한 사용자만 지정할 수 있습니다.");
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      // 낸 공개키는 그 위원의 번호에 묶여 있다(증명의 문맥이 선거와 번호). 같은 사람이 같은 번호로 남으면 키를 그대로 두고,
      // 빠진 사람의 키는 지우고, 번호가 바뀐 사람은 다시 내야 한다. 선거의 암호화 키는 확정할 때 그때의 위원 키를 곱해 정하므로
      // 초안에서는 위원마다 따로 바꿔도 된다.
      const before = await tx.trustee.findMany({ where: { electionId: id } });
      const kept = before.filter((t) => userIds[t.index] === t.userId);
      const keptIds = new Set(kept.map((t) => t.userId));
      const resubmit = before.filter((t) => t.keySubmittedAt && !keptIds.has(t.userId) && userIds.includes(t.userId)).map((t) => t.userId);
      await tx.trustee.deleteMany({ where: { electionId: id, id: { notIn: kept.map((t) => t.id) } } });
      await tx.trustee.createMany({
        data: userIds.flatMap((userId, index) => (keptIds.has(userId) ? [] : [{ electionId: id, userId, index }])),
      });
      await this.audit.append({
        actorId: user.id, action: "election.trustees.set", resourceType: "ELECTION", resourceId: id,
        detail: { userIds, keysKept: kept.filter((t) => t.keySubmittedAt).length, keysDropped: before.filter((t) => t.keySubmittedAt && !keptIds.has(t.userId)).length },
      }, tx);
      return { id, status: "DRAFT", resubmit };
    });
  }

  /**
   * 초안 파기. 확정하기 전의 초안만 지울 수 있고, 위원이 공개키를 냈든 안 냈든 상관없다.
   * 초안은 투표함에 등록된 적이 없고(등록은 확정할 때 한다) 선거인에게 보인 적도 없어서, 딸린 것을 모두 지운다:
   * 문항과 선택지, 위원과 낸 공개키, 미리 떠 둔 명부, 승인 요청, 이 선거에만 건 권한(회수). 감사 로그에는 수만 남긴다.
   */
  async remove(user: RequestUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "확정한 선거는 파기할 수 없습니다. 취소나 무효 처리를 써 주세요.");
      // 확정한 적이 있으면 투표함에 등록됐을 수 있다. 초안에는 없어야 하는 값이다.
      if (e.frozenAt !== null) throw conflict("ELECTION_NOT_DRAFT", "확정한 적이 있는 선거는 파기할 수 없습니다.");
      const now = this.clock.now();
      const where = { electionId: id };
      const trustees = await tx.trustee.findMany({ where, select: { keySubmittedAt: true } });
      const approvals = await tx.approval.deleteMany({ where: { action: where } });
      const requests = await tx.eligibilityRequest.deleteMany({ where });
      const counts = {
        options: (await tx.option.deleteMany({ where: { contest: where } })).count,
        contests: (await tx.contest.deleteMany({ where })).count,
        trustees: trustees.length,
        trusteeKeys: trustees.filter((t) => t.keySubmittedAt).length,
        // 위원이 계정 보관함에 맡긴 비밀키 암호문. 위원 행을 지울 때 함께 지워진다(ON DELETE CASCADE)
        keyEscrows: await tx.trusteeKeyEscrow.count({ where }),
        electorateEntries: (await tx.electorateEntry.deleteMany({ where })).count,
        pendingActions: (await tx.pendingAction.deleteMany({ where })).count,
        approvals: approvals.count,
        eligibilityRequests: requests.count,
        revokedGrants: (await tx.grant.updateMany({ where: { resourceType: "ELECTION", resourceId: id, revokedAt: null }, data: { revokedAt: now } })).count,
      };
      await tx.trustee.deleteMany({ where });
      await tx.turnoutSnapshot.deleteMany({ where });
      await tx.extension.deleteMany({ where });
      await tx.objection.deleteMany({ where });
      await tx.issuerKey.deleteMany({ where });
      await tx.tallyProgress.deleteMany({ where });
      await tx.election.updateMany({ where: { parentElectionId: id }, data: { parentElectionId: null } });
      await tx.election.delete({ where: { id } });
      await this.audit.append({ actorId: user.id, action: "election.delete", resourceType: "ELECTION", resourceId: id, detail: { orgId: e.orgId, ...counts } }, tx);
      return { id, deleted: true, ...counts };
    }).catch((err: unknown) => {
      // 아직 모르는 기록이 이 초안에 걸려 있으면 지우지 않는다
      if (isForeignKeyViolation(err)) throw conflict("DRAFT_HAS_RECORDS", "이 초안에 딸린 기록이 남아 있어 파기할 수 없습니다.");
      throw err;
    });
  }

  /** 개표 위원 본인이 공개키와 "비밀키를 안다"는 증명을 낸다. 증명이 틀리면 받지 않는다. */
  async submitTrusteeKey(user: RequestUser, id: string, body: TrusteeKeyRequest) {
    const exists = await this.prisma.election.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw notFound("선거를 찾을 수 없습니다.");
    const mine = await this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } });
    if (!mine) {
      await this.audit.append({ actorId: user.id, action: "election.trustee.key.denied", resourceType: "ELECTION", resourceId: id, detail: { reason: "NOT_TRUSTEE" } });
      throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
    }
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw notDraft();
      const t = await tx.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } });
      if (!t) throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
      let ok: boolean;
      try {
        const c = BigInt("0x" + body.pok.c);
        const z = BigInt("0x" + body.pok.z);
        ok = c < ristretto.q && z < ristretto.q && S.verifyKey(trusteeCtx(id, t.index), ristretto.dec(Buffer.from(body.h, "hex")), { c, z });
      } catch {
        ok = false;
      }
      if (!ok) throw badRequest("공개키의 증명이 맞지 않습니다. 이 선거와 위원 번호로 만든 키인지 확인해 주세요.", "INVALID_KEY_PROOF");
      await tx.trustee.update({
        where: { id: t.id },
        data: { publicKey: body.h, keyProof: { c: body.pok.c, z: body.pok.z }, keySubmittedAt: this.clock.now() },
      });
      // 다른 키로 맡겨 둔 보관분은 이제 쓸모가 없다
      await tx.trusteeKeyEscrow.deleteMany({ where: { trusteeId: t.id, publicKey: { not: body.h } } });
      await this.audit.append({ actorId: user.id, action: "election.trustee.key", resourceType: "ELECTION", resourceId: id, detail: { index: t.index, h: body.h } }, tx);
      return { id, status: "DRAFT" };
    });
  }

  // ── 확정 ──

  /**
   * 확정: 위원 전원의 키 확인 → 명부 스냅숏 → 발급 키 생성(비밀키는 암호화해 보관) → 투표함에 등록.
   * 한 트랜잭션에서 하므로 투표함 등록이 실패하면 전부 취소된다.
   */
  async freeze(user: RequestUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "이미 확정된 선거입니다.");
      const now = this.clock.now();
      if (e.closesAt <= now) throw unprocessable("ELECTION_WINDOW_PAST", "종료 시각이 이미 지났습니다.");

      const contests = await tx.contest.findMany({ where: { electionId: id }, orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } });
      if (contests.length === 0) throw unprocessable("NO_CONTESTS", "문항이 없습니다.");

      // 기명투표는 표를 암호화하지 않으므로 개표 위원도, 발급 키도, 투표함도 쓰지 않는다.
      const open = e.ballotType === "OPEN";
      // 순위 선택은 암호화한 표의 조합으로만 센다. 기명투표와 함께 쓸 수 없다.
      if (open && contests.some((c) => c.type === "RANKED")) throw unprocessable("NOT_SUPPORTED", "기명투표에서는 순위 선택 문항을 쓸 수 없습니다. 문항 유형이나 투표 방식을 바꿔 주세요.");
      const trustees = open ? [] : await tx.trustee.findMany({ where: { electionId: id }, orderBy: { index: "asc" } });
      if (!open) {
        if (trustees.length === 0) throw unprocessable("NO_TRUSTEES", "개표 위원을 지정해 주세요.");
        if (trustees.some((t) => !t.publicKey || !t.keyProof)) throw conflict("TRUSTEE_KEYS_MISSING", "개표 위원 전원이 공개키를 내야 확정할 수 있습니다.");
      }

      // 초안에서 명부를 미리 떠서 고쳐 두었으면 그 명부를 그대로 굳힌다. 아니면 지금 명단에서 뜬다.
      // 명부 없는 선거: 명부를 뜨지 않는다. 관리자가 적은 전체 학생 수와 그 출처를 굳히고, 참여 기록은 투표권을 줄 때 생긴다.
      const openMode = e.electorateMode === "OPEN";
      const openNote = e.electorateNote?.trim() ?? "";
      if (openMode && (!e.electorateTotal || e.electorateTotal < 1 || !openNote)) {
        throw unprocessable("ELECTORATE_TOTAL_REQUIRED", "전체 학생 수와 그 수의 출처를 적어 주세요.");
      }
      const taken = !openMode && e.electorateTakenAt !== null;
      if (!openMode && !taken && !e.groupVersionId) throw unprocessable("NO_ROSTER", "선거인 명부로 쓸 명단을 지정해 주세요.");
      const members = openMode
        ? []
        : taken
          ? await tx.electorateEntry.findMany({ where: { electionId: id } })
          : await tx.groupMember.findMany({ where: { versionId: e.groupVersionId!, ...(e.categoryFilter ? { category: e.categoryFilter } : {}) } });
      if (!openMode && members.length === 0) throw unprocessable("EMPTY_ELECTORATE", "선거인이 한 명도 없습니다.");
      const size = openMode ? e.electorateTotal! : members.length;
      const hashOf = () => (openMode ? openRosterHash(size, openNote) : contentHash(members));
      const frozenMode = openMode ? { electorateMode: "OPEN", electorateTotal: size } : {};
      if (size < SMALL_ELECTORATE && e.turnoutVisibility !== "NONE" && e.turnoutRefreshMin === 0) {
        throw unprocessable("TURNOUT_REALTIME_TOO_SMALL", `선거인이 ${SMALL_ELECTORATE}명 미만이면 투표율을 실시간으로 공개할 수 없습니다.`);
      }

      const rules = e.rules as Rules;
      const rosterRows = members.map((m) => ({ electionId: id, studentId: m.studentId, name: m.name, email: m.email, category: m.category, source: m.source }));
      if (open) {
        if (!taken && !openMode) await tx.electorateEntry.createMany({ data: rosterRows });
        const rosterHash = hashOf();
        await tx.election.update({ where: { id }, data: { status: "FROZEN", frozenAt: now, rosterHash, electorateTakenAt: openMode ? null : e.electorateTakenAt ?? now, ...(openMode ? { electorateNote: openNote } : {}) } });
        await this.audit.append({
          actorId: user.id, action: "election.freeze", resourceType: "ELECTION", resourceId: id,
          detail: { electorate: size, ...frozenMode, rosterHash, groupVersionId: e.groupVersionId, ballotType: "OPEN", approvalRules: e.approvalRules as Prisma.InputJsonObject },
        }, tx);
        return { id, status: effectiveStatus({ ...e, status: "FROZEN" }, now) as string };
      }
      const sk = await blindToken.generateIssuerKey(2048);
      const election: ElectionJson = {
        id,
        title: e.title,
        contests: contests.map(contestJson),
        issuerKey: { n: sk.n.toString(16), e: sk.e.toString(16) },
        trustees: trustees.map((t) => ({ h: t.publicKey!, pok: t.keyProof as { c: string; z: string } })),
        allowRevote: rules.revote === true,
      };
      checkBallotSize(election.contests);
      let h: string;
      try {
        h = Buffer.from(ristretto.enc(electionKey(election).h)).toString("hex");
      } catch {
        throw unprocessable("INVALID_TRUSTEE_KEY", "개표 위원의 공개키 증명을 확인하지 못했습니다.");
      }

      if (!taken && !openMode) await tx.electorateEntry.createMany({ data: rosterRows });
      const rosterHash = hashOf();
      await tx.issuerKey.create({ data: { electionId: id, enc: sealIssuerSecret(this.config.issuerKek, id, sk.d) } });
      await tx.election.update({
        where: { id },
        data: {
          status: "FROZEN", frozenAt: now, rosterHash, electorateTakenAt: openMode ? null : e.electorateTakenAt ?? now,
          ...(openMode ? { electorateNote: openNote } : {}),
          issuerPublicKey: election.issuerKey.n, encryptionPublicKey: h,
          electionJson: election as unknown as Prisma.InputJsonObject,
        },
      });
      // 투표함 호출을 감사 로그보다 먼저 둔다: 감사 로그의 잠금을 쥔 채로 바깥 호출을 기다리지 않기 위해서다.
      // 개표 기준이 있으면 투표함은 기준 충족을 확인받기 전까지 복호화 제출을 받지 않는다 (DESIGN 8.3: 미달이면 표를 열지 않는다)
      const holdDecryptions = quorumOf(rules, size, 0).quorumPct !== null;
      await this.box.registerElection(id, { election, opensAt: e.opensAt.toISOString(), closesAt: e.closesAt.toISOString(), ...(holdDecryptions ? { holdDecryptions } : {}) });
      await this.audit.append({
        actorId: user.id, action: "election.freeze", resourceType: "ELECTION", resourceId: id,
        detail: {
          electorate: size, ...frozenMode, rosterHash, groupVersionId: e.groupVersionId, issuerKeyN: election.issuerKey.n, encryptionKey: h,
          approvalRules: e.approvalRules as Prisma.InputJsonObject,
        },
      }, tx);
      return { id, status: effectiveStatus({ ...e, status: "FROZEN" }, now) as string };
    }, TX_LONG);
  }

  // ── 조회 ──

  private entryOf(user: RequestUser, electionId: string) {
    if (!user.studentId) return null;
    return this.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId: user.studentId } } });
  }

  /** 내가 선거인이거나, 개표 위원이거나, 관리 권한이 있는 선거 */
  async list(user: RequestUser): Promise<ElectionListItem[]> {
    const now = this.clock.now();
    const or: Prisma.ElectionWhereInput[] = [{ trustees: { some: { userId: user.id } } }];
    if (user.studentId) or.push({ electorate: { some: { studentId: user.studentId, ineligibleAt: null } } });
    // 관리 권한이 걸린 범위. canManage 는 이 범위에 드는지로 정한다.
    let managesAll = false;
    const managed = { orgs: new Set<string>(), events: new Set<string>(), elections: new Set<string>() };
    for (const g of await this.rbac.activeGrants(user.id)) {
      if (!ELECTION_MANAGE_PERMISSIONS.some((p) => grantAllows(g, p))) continue;
      if (g.resourceType === "SYSTEM") managesAll = true;
      else if (g.resourceType === "ORGANIZATION" && g.resourceId) managed.orgs.add(g.resourceId);
      else if (g.resourceType === "ELECTION_EVENT" && g.resourceId) managed.events.add(g.resourceId);
      else if (g.resourceType === "ELECTION" && g.resourceId) managed.elections.add(g.resourceId);
    }
    // 명부 없는 선거는 로그인한 사람 모두가 참여한다. 누구나 단체를 만들 수 있으므로, 확인된 단체의 선거만 목록에 저절로 나온다.
    // 확인되지 않은 단체의 선거는 주소로 들어가면 참여할 수 있고, 한 번 참여하면 위의 조건으로 목록에 나온다.
    if (user.studentId) or.push({ electorateMode: "OPEN", status: { not: "DRAFT" }, org: { verifiedAt: { not: null } } });
    if (managesAll) or.push({});
    if (managed.orgs.size) or.push({ orgId: { in: [...managed.orgs] } });
    if (managed.events.size) or.push({ eventId: { in: [...managed.events] } });
    if (managed.elections.size) or.push({ id: { in: [...managed.elections] } });
    const elections = await this.prisma.election.findMany({
      where: { OR: or },
      orderBy: { opensAt: "desc" },
      include: {
        electorate: { where: { studentId: user.studentId ?? "", ineligibleAt: null }, select: { tokenIssuedAt: true } },
        trustees: { where: { userId: user.id }, select: { id: true } },
        org: { select: { name: true, verifiedAt: true } },
      },
    });
    return elections.map((e) => ({
      id: e.id, title: e.title, status: effectiveStatus(e, now), opensAt: e.opensAt, closesAt: e.closesAt, ballotType: e.ballotType,
      org: { name: e.org.name, verified: e.org.verifiedAt !== null },
      eligible: e.electorate.length > 0 || (e.electorateMode === "OPEN" && e.status !== "DRAFT" && !!user.studentId),
      electorateMode: e.electorateMode, tokenIssuedAt: e.electorate[0]?.tokenIssuedAt ?? null,
      trustee: e.trustees.length > 0,
      canManage: managesAll || managed.orgs.has(e.orgId) || (!!e.eventId && managed.events.has(e.eventId)) || managed.elections.has(e.id),
    }));
  }

  async detail(user: RequestUser, id: string): Promise<ElectionDetail> {
    const e = await this.prisma.election.findUnique({
      where: { id },
      include: {
        contests: { orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } },
        org: { select: { name: true, verifiedAt: true } },
        extensions: { orderBy: { round: "asc" } },
      },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const [entry, trustee, perms] = await Promise.all([
      this.entryOf(user, id),
      this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } }),
      this.rbac.permissionsOn(user.id, { type: "ELECTION", id }),
    ]);
    const openMode = e.electorateMode === "OPEN" && e.status !== "DRAFT";
    const eligible = openMode ? !!user.studentId && !entry?.ineligibleAt : !!entry && !entry.ineligibleAt;
    const canManage = ELECTION_MANAGE_PERMISSIONS.some((p) => perms.has(p)) || perms.has("audit.view");
    if (!eligible && !trustee && !canManage) {
      await this.audit.append({ actorId: user.id, action: "election.view.denied", resourceType: "ELECTION", resourceId: id });
      throw forbidden("이 선거의 선거인 명부에 없습니다.", "NOT_ELIGIBLE");
    }
    return {
      id: e.id, title: e.title, election: electionJsonOf(e), status: effectiveStatus(e, this.clock.now()),
      org: { name: e.org.name, verified: e.org.verifiedAt !== null },
      // 선택지의 순서는 ElectionJson.contests[].options 와 같다. 참고 자료는 여기에만 있고 선거 정의에는 들어가지 않는다.
      contests: e.contests.map((c) => ({
        title: c.title, type: c.type, ...(c.type === "RANKED" ? { ranked: c.ranked } : {}),
        options: c.options.map((o) => ({ label: o.label, number: o.number, materials: materialsOf(o.detail) })),
      })),
      opensAt: e.opensAt, closesAt: e.closesAt, boxUrl: this.config.boxPublicUrl, rules: e.rules,
      turnoutVisibility: e.turnoutVisibility, turnoutRefreshMin: e.turnoutRefreshMin,
      ballotType: e.ballotType, electorateMode: e.electorateMode,
      electorateTotal: e.electorateMode === "OPEN" ? e.electorateTotal : null, electorateNote: e.electorateMode === "OPEN" ? e.electorateNote : null,
      extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason,
      me: {
        eligible, tokenIssuedAt: entry?.tokenIssuedAt ?? null,
        trustee: trustee ? { index: trustee.index, keySubmitted: !!trustee.keySubmittedAt } : null,
        permissions: [...perms].sort(),
      },
    };
  }

  /** 진행 현황. 표 수와 복호화 제출 여부는 투표함에서 읽는다(읽지 못하면 표 수는 null, 제출 여부는 false). */
  async admin(id: string): Promise<ElectionAdminView> {
    const e = await this.prisma.election.findUnique({
      where: { id },
      include: {
        contests: { orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } },
        trustees: { orderBy: { index: "asc" }, include: { user: { select: { name: true } } } },
        extensions: { orderBy: { round: "asc" } },
      },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    // 초안이었다가 취소된 선거는 명부를 굳힌 적이 없다
    const frozen = e.frozenAt !== null;
    const secret = e.ballotType === "SECRET";
    const [turnout, head, openBallots, excluded] = await Promise.all([
      frozen ? turnoutCounts(this.prisma, e) : null,
      frozen && secret ? this.box.getHead(id).catch(() => null) : null,
      frozen && !secret ? this.prisma.openBallot.count({ where: { electionId: id } }) : null,
      frozen ? this.prisma.electorateEntry.count({ where: { electionId: id, ineligibleAt: { not: null } } }) : null,
    ]);
    const electorate = turnout?.electorate ?? null;
    const issued = turnout?.issued ?? null;
    const ballots = secret ? (head?.count ?? null) : openBallots;
    const decrypted = new Set(head?.decryptions.submitted ?? []);
    return {
      id: e.id, orgId: e.orgId, title: e.title, status: effectiveStatus(e, this.clock.now()), opensAt: e.opensAt, closesAt: e.closesAt,
      contests: e.contests.map((c) => ({
        title: c.title, type: c.type, winRule: c.winRule, ...(c.type === "RANKED" ? { ranked: c.ranked } : {}),
        options: c.options.map((o) => ({ label: o.label, number: o.number, detail: o.detail })),
      })),
      rules: e.rules, groupVersionId: e.groupVersionId, categoryFilter: e.categoryFilter,
      turnoutVisibility: e.turnoutVisibility, turnoutRefreshMin: e.turnoutRefreshMin, ballotType: e.ballotType,
      frozenAt: e.frozenAt, rosterHash: e.rosterHash, electorate, issued,
      electorateMode: e.electorateMode, electorateTotal: e.electorateTotal, electorateNote: e.electorateNote,
      invalid: turnout?.invalid ?? null, valid: turnout?.valid ?? null,
      ...(e.electorateEmpty ? { electorateEmpty: true } : {}),
      boxBallots: head?.count ?? null, ballots, boxStatus: head?.status ?? null,
      approvalRules: e.approvalRules, extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason,
      tallyReleasedAt: e.tallyReleasedAt, excluded,
      ...(turnout ? quorumOf(e.rules as Rules, turnout.electorate, turnout.valid) : { quorumPct: quorumOf(e.rules as Rules, 0, 0).quorumPct, quorumMet: null }),
      trustees: e.trustees.map((t) => ({
        index: t.index, userId: t.userId, name: t.user.name, keySubmitted: !!t.keySubmittedAt,
        decryptionSubmitted: decrypted.has(t.index),
      })),
    };
  }
}
