import { Injectable } from "@nestjs/common";
import { type Election, Prisma } from "@prisma/client";
import { dkgAccept, type DkgMessage, type KeygenJson } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../common/errors.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";
import { ELECTION_MANAGE_PERMISSIONS } from "../rbac/permissions.js";
import { RbacService } from "../rbac/rbac.service.js";
import type { KeygenPostRequest, KeygenView } from "./dto.js";
import { expireFreezeRequest } from "./freeze-request.js";
import { canStartKeygen, keygenOf, keygenPublicKey, keygenStatus, newKeygen } from "./keygen.js";

const json = (k: KeygenJson) => k as unknown as Prisma.InputJsonObject;

/**
 * 문턱 방식(t-of-n)의 키 생성 절차 (PROTOCOL.md 9절). 실험 기능이다.
 *
 * 기록은 이 서비스가 초안 단계에서 받아 둔다. 위원이 누구이고 몇 번인지 아는 곳이 여기이고, 투표함은 확정할 때에야 선거를 알게 되기 때문이다.
 * 확정할 때 끝난 기록이 ElectionJson.keygen 으로 들어가 투표함에 등록되고, 그때부터 게시판의 체인이 이 기록에 묶인다.
 *
 * 이 서비스는 기록을 전달만 한다: 몫은 받는 위원의 통신 키로 암호화되어 있어 읽을 수 없고, 모든 기록은 위원의 통신 키로 서명되어 있어 고칠 수 없다.
 * 할 수 있는 일과 그것을 위원이 어떻게 알아채는지는 PROTOCOL.md 10.2절에 있다(전달하지 않기, 위원 자리를 제 키로 채우기).
 */
@Injectable()
export class KeygenService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
  ) {}

  private async lock(tx: Tx, id: string): Promise<Election> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Election" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) throw notFound("선거를 찾을 수 없습니다.");
    return tx.election.findUniqueOrThrow({ where: { id } });
  }

  /**
   * 새 절차를 시작한다(선거 행을 잠근 트랜잭션 안에서 부른다). 앞선 기록은 버리고, 위원이 낸 것으로 적어 둔 값도 지운다.
   * 문턱 방식이 아니거나 아직 시작할 수 없는 설정(위원이 t 명보다 적다)이면 기록을 비워 둔다.
   * 위원이 보관소에 맡긴 비밀은 그대로 둔다: 같은 비밀로도 새 절차에서는 전혀 다른 통신 키와 다항식이 나온다 (9.7절).
   */
  async restart(tx: Tx, e: Pick<Election, "id" | "keyMode" | "keyThreshold" | "ballotType">, actorId: string, reason: string): Promise<KeygenJson | null> {
    const n = await tx.trustee.count({ where: { electionId: e.id } });
    const threshold = e.keyMode === "THRESHOLD" && e.ballotType === "SECRET";
    const keygen = threshold && canStartKeygen(e.keyThreshold, n) ? newKeygen(e.keyThreshold, n) : null;
    await tx.election.update({ where: { id: e.id }, data: { keygen: keygen ? json(keygen) : Prisma.DbNull, keygenStartedAt: keygen ? this.clock.now() : null } });
    await tx.trustee.updateMany({ where: { electionId: e.id }, data: { publicKey: null, keyProof: Prisma.DbNull, keySubmittedAt: null } });
    await expireFreezeRequest(tx, this.audit, e.id);
    if (threshold) {
      await this.audit.append({
        actorId, action: "election.keygen.start", resourceType: "ELECTION", resourceId: e.id,
        detail: { reason, t: e.keyThreshold, n, ceremony: keygen?.ceremony ?? null },
      }, tx);
    }
    return keygen;
  }

  private async viewOf(db: Tx | PrismaService, e: Election, me: number | null): Promise<KeygenView> {
    const trustees = await db.trustee.findMany({ where: { electionId: e.id }, orderBy: { index: "asc" }, include: { user: { select: { name: true } } } });
    const base = {
      id: e.id, status: e.status as string, mode: e.keyMode, threshold: e.keyThreshold, me,
      trustees: trustees.map((t) => ({ index: t.index, name: t.user.name })),
    };
    const keygen = e.keyMode === "THRESHOLD" ? keygenOf(e) : null;
    if (!keygen) return { ...base, keygen: null, stage: null, waiting: [], verdicts: [], publicKey: null, startedAt: null };
    const st = keygenStatus(e.id, keygen);
    return {
      ...base, keygen, stage: st.stage, waiting: st.waiting, verdicts: st.verdicts,
      publicKey: st.stage === "complete" ? keygenPublicKey(e.id, keygen) : null,
      startedAt: e.keygenStartedAt,
    };
  }

  /** 절차의 기록과 진행 상태. 이 선거의 위원과 선거를 관리하는 사람이 본다. 기록에는 비밀이 없다(몫은 받는 위원만 풀 수 있는 암호문이다). */
  async get(user: RequestUser, id: string): Promise<KeygenView> {
    const e = await this.prisma.election.findUnique({ where: { id } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const [mine, perms] = await Promise.all([
      this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } }, select: { index: true } }),
      this.rbac.permissionsOn(user.id, { type: "ELECTION", id }),
    ]);
    if (!mine && !ELECTION_MANAGE_PERMISSIONS.some((p) => perms.has(p)) && !perms.has("audit.view")) {
      await this.audit.append({ actorId: user.id, action: "election.keygen.view.denied", resourceType: "ELECTION", resourceId: id });
      throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
    }
    return this.viewOf(this.prisma, e, mine?.index ?? null);
  }

  /**
   * 위원 본인이 기록 하나를 올린다. 자리(위원 번호)는 보낸 사람의 계정으로 정하고, 기록은 dkgAccept 로만 받는다:
   * 자리에 맞는 서명, 단계의 순서, 한 번만 쓰는 자리. 같은 기록을 다시 올리면 그대로 받고(위원의 기기는 같은 입력에서 같은 기록을 만든다),
   * 다른 기록으로 바꾸려 하면 409 KEYGEN_SLOT_TAKEN 이다.
   * 선거 행을 잠근 채 읽고 확인하고 쓰므로, 두 위원이 동시에 올려도 한쪽의 기록이 사라지지 않는다.
   */
  async post(user: RequestUser, id: string, body: KeygenPostRequest): Promise<KeygenView> {
    const exists = await this.prisma.election.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw notFound("선거를 찾을 수 없습니다.");
    const denied = async (reason: string) => {
      await this.audit.append({ actorId: user.id, action: "election.keygen.post.denied", resourceType: "ELECTION", resourceId: id, detail: { reason } });
      return forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
    };
    if (!(await this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } }, select: { id: true } }))) throw await denied("NOT_TRUSTEE");

    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "확정된 선거의 키 절차는 바꿀 수 없습니다.");
      const t = await tx.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } } });
      if (!t) throw forbidden("이 선거의 개표 위원이 아닙니다.", "NOT_TRUSTEE");
      const current = e.keyMode === "THRESHOLD" ? (e.keygen as unknown as KeygenJson | null) : null;
      if (!current) throw conflict("KEYGEN_NOT_STARTED", "키 절차가 시작되지 않았습니다. 관리자가 개표 위원과 필요한 위원 수를 정해야 합니다.");
      // 위원의 기기가 보고 만든 절차가 지금 절차와 다르면(그사이 다시 시작됐으면) 받지 않는다
      if (body.ceremony !== current.ceremony) throw conflict("KEYGEN_RESTARTED", "키 절차가 다시 시작되었습니다. 새로 고친 뒤 다시 해 주세요.");

      const record = body.record as never;
      let message: DkgMessage;
      if (body.kind === "complaint") {
        // 불만은 낸 위원의 번호가 기록 안에 있다. 남의 이름으로는 낼 수 없다(서명이 맞지 않기도 한다)
        if ((body.record as { by?: unknown }).by !== t.index) throw badRequest("자기 번호로만 불만을 낼 수 있습니다.", "KEYGEN_REJECTED");
        message = { kind: "complaint", record };
      } else message = { kind: body.kind, trustee: t.index, record };

      const before = keygenStatus(id, current);
      let next: KeygenJson;
      try {
        next = dkgAccept(id, current, message);
      } catch (err) {
        const why = err instanceof Error ? err.message : "";
        if (why.includes("이미 다른 기록")) {
          throw conflict("KEYGEN_SLOT_TAKEN", "이 위원 자리에는 이미 다른 기록이 올라와 있습니다. 자리는 한 번만 쓸 수 있습니다. 다른 기기에서 다른 비밀로 진행했다면 그 비밀을 써야 합니다.");
        }
        // 틀린 서명, 단계를 건너뛴 기록, 모양이 틀린 기록. 무엇이 틀렸는지는 암호 라이브러리의 설명을 그대로 전한다(공개 기록에 대한 설명뿐이다).
        throw new ApiError(400, "KEYGEN_REJECTED", `기록을 받지 않았습니다: ${why.slice(0, 200) || "형식이 올바르지 않습니다"}`);
      }
      const after = keygenStatus(id, next);
      // 읽은 값을 다시 적어 저장한다 (9.8절)
      await tx.election.update({ where: { id }, data: { keygen: json(keygenOf({ keygen: next })!) } });
      const now = this.clock.now();
      if (body.kind === "key") {
        // keyId: 위원이 간직한 비밀의 식별값. 이 위원이 보관소에 맡긴 것 가운데 어느 것이 이 절차에 쓴 비밀인지 가리키는 데만 쓴다.
        await tx.trustee.update({ where: { id: t.id }, data: { keySubmittedAt: now, ...(body.keyId ? { publicKey: body.keyId } : {}) } });
        if (body.keyId) await tx.trusteeKeyEscrow.deleteMany({ where: { trusteeId: t.id, publicKey: { not: body.keyId } } });
      }
      await this.audit.append({
        actorId: user.id, action: "election.keygen.post", resourceType: "ELECTION", resourceId: id,
        detail: { ceremony: current.ceremony, kind: body.kind, index: t.index, stage: after.stage },
      }, tx);
      if (after.stage === "aborted" && before.stage !== "aborted") {
        await this.audit.append({
          actorId: user.id, action: "election.keygen.abort", resourceType: "ELECTION", resourceId: id,
          detail: { ceremony: current.ceremony, verdicts: after.verdicts },
        }, tx);
      }
      if (after.stage === "complete" && before.stage !== "complete") {
        await this.audit.append({
          actorId: user.id, action: "election.keygen.complete", resourceType: "ELECTION", resourceId: id,
          detail: { ceremony: current.ceremony, t: next.t, n: next.n, publicKey: keygenPublicKey(id, next) },
        }, tx);
      }
      return this.viewOf(tx, { ...e, keygen: next as unknown as Prisma.JsonValue }, t.index);
    });
  }

  /**
   * 관리자가 키 절차를 다시 시작한다: 불만이 올라와 무효가 됐을 때, 위원이 끝까지 오지 않을 때, 위원이 비밀을 잃었을 때.
   * 새 이름의 빈 기록으로 바꾸고 앞선 기록은 버린다. 초안에서만 된다.
   */
  async restartByAdmin(user: RequestUser, id: string): Promise<KeygenView> {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, id);
      if (e.status !== "DRAFT") throw conflict("ELECTION_NOT_DRAFT", "확정된 선거의 키 절차는 다시 시작할 수 없습니다.");
      if (e.keyMode !== "THRESHOLD" || e.ballotType !== "SECRET") throw conflict("KEY_MODE_NOT_THRESHOLD", "문턱 방식의 선거가 아닙니다.");
      const keygen = await this.restart(tx, e, user.id, "ADMIN");
      if (!keygen) throw conflict("KEYGEN_NOT_STARTABLE", "개표 위원 수가 개표에 필요한 위원 수보다 적습니다. 위원을 더 지정하거나 필요한 수를 줄여 주세요.");
      return this.viewOf(tx, { ...e, keygen: keygen as unknown as Prisma.JsonValue, keygenStartedAt: this.clock.now() }, null);
    });
  }
}
