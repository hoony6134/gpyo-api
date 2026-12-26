import { Injectable } from "@nestjs/common";
import type { Election, ElectorateEntry, Prisma, RequestStatus } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { isUniqueViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { approversOf, effectiveStatus } from "../elections/status.js";
import { grantAllows, RbacService } from "../rbac/rbac.service.js";
import type { DecisionResponse, FileRequestBody, MyRequestDto, MyRequestState, RequestSummary, ReviewItemDto } from "./dto.js";

/** 한 사람이 한 선거에 낼 수 있는 신청 수 (반려된 뒤 다시 내는 것 포함) */
export const MAX_REQUESTS_PER_ELECTION = 3;
/** 심사함에 보여 주는 "최근에 처리한 신청" 수 */
const RECENT_DECIDED = 50;

/**
 * 신청·승인을 받는 기간: 명부를 확정한 뒤부터 투표가 끝나기 전까지.
 *
 * - 확정 전(DRAFT)에는 선거인 명부가 아직 없다. 명단을 직접 고치면 된다.
 * - 투표가 끝나면(종료 시각이 지났거나 집계·공표됨) 추가해도 투표할 수 없고, 마감 때 굳힌 선거인 수(투표율·개표 기준의 분모)가
 *   달라진다. 그래서 승인은 막고 반려만 받는다.
 */
type Window = "NOT_FROZEN" | "OPEN" | "CLOSED";
const windowOf = (e: Pick<Election, "status" | "closesAt">, now: Date): Window =>
  e.status === "DRAFT" ? "NOT_FROZEN" : e.status === "FROZEN" && now < e.closesAt ? "OPEN" : "CLOSED";

const BLOCK: Record<string, () => ApiError> = {
  ELECTION_NOT_FROZEN: () => conflict("ELECTION_NOT_FROZEN", "아직 선거인 명부가 확정되지 않았습니다."),
  REQUESTS_CLOSED: () => conflict("REQUESTS_CLOSED", "투표가 끝나서 이의신청을 받지 않습니다."),
  STUDENT_ID_REQUIRED: () => unprocessable("STUDENT_ID_REQUIRED", "학번이 확인된 계정으로만 신청할 수 있습니다."),
  ALREADY_ELIGIBLE: () => conflict("ALREADY_ELIGIBLE", "이미 선거인 명부에 있습니다."),
  MARKED_INELIGIBLE: () => conflict("MARKED_INELIGIBLE", "선거권이 없는 것으로 확인된 상태입니다. 선거관리위원회에 문의해 주세요."),
  REQUEST_PENDING: () => conflict("REQUEST_PENDING", "이미 접수된 신청이 있습니다. 결과를 기다려 주세요."),
  REQUEST_LIMIT: () => conflict("REQUEST_LIMIT", `한 선거에 ${MAX_REQUESTS_PER_ELECTION}번까지만 신청할 수 있습니다. 선거관리위원회에 문의해 주세요.`),
};

const withDecision = {
  action: { include: { approvals: { orderBy: { createdAt: "desc" }, include: { approver: { select: { name: true } } } } } },
} satisfies Prisma.EligibilityRequestInclude;
const forReview = {
  ...withDecision,
  user: { select: { name: true, studentId: true, email: true } },
  election: { select: { id: true, title: true, status: true, opensAt: true, closesAt: true, approvalRules: true, frozenAt: true } },
} satisfies Prisma.EligibilityRequestInclude;
type WithDecision = Prisma.EligibilityRequestGetPayload<{ include: typeof withDecision }>;
type ForReview = Prisma.EligibilityRequestGetPayload<{ include: typeof forReview }>;

// 심사자의 말은 처리가 끝난 뒤에만 신청자에게 보인다(여럿이 승인하는 동안의 중간 메모는 보이지 않고, 선거가 끝나 닫힌 신청에는 결론이 없다)
const mineOf = (r: WithDecision): MyRequestDto => ({
  id: r.id, kind: r.kind, reason: r.reason ?? "", status: r.status, createdAt: r.createdAt, decidedAt: r.decidedAt,
  note: r.status === "PENDING" || r.status === "CLOSED" ? null : r.action?.approvals[0]?.note || null,
});

@Injectable()
export class RequestsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
  ) {}

  /** 선거 행을 잠근다. 같은 선거의 신청·승인·조기 종료·확정이 한 줄로 선다. */
  private async lock(tx: Tx, id: string): Promise<Election> {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Election" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) throw notFound("선거를 찾을 수 없습니다.");
    return tx.election.findUniqueOrThrow({ where: { id } });
  }

  /** 지금 새 신청을 낼 수 없는 이유. 낼 수 있으면 null. */
  private blockOf(e: Election, now: Date, user: RequestUser, entry: ElectorateEntry | null, mine: { status: RequestStatus }[]): string | null {
    const w = windowOf(e, now);
    if (w === "NOT_FROZEN") return "ELECTION_NOT_FROZEN";
    // 명부 없는 선거는 로그인한 사람 모두가 참여하므로 넣어 달라고 신청할 일이 없다
    if (e.electorateMode === "OPEN") return "ALREADY_ELIGIBLE";
    if (entry) return entry.ineligibleAt ? "MARKED_INELIGIBLE" : "ALREADY_ELIGIBLE";
    if (w === "CLOSED") return "REQUESTS_CLOSED";
    if (!user.studentId) return "STUDENT_ID_REQUIRED";
    if (mine.some((r) => r.status === "PENDING")) return "REQUEST_PENDING";
    if (mine.length >= MAX_REQUESTS_PER_ELECTION) return "REQUEST_LIMIT";
    return null;
  }

  private entryOf(db: Tx | PrismaService, user: RequestUser, electionId: string) {
    if (!user.studentId) return null;
    return db.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId: user.studentId } } });
  }

  // ── 유권자 ──

  async file(user: RequestUser, electionId: string, body: FileRequestBody): Promise<MyRequestDto> {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.lock(tx, electionId);
      const [entry, mine] = await Promise.all([
        this.entryOf(tx, user, electionId),
        tx.eligibilityRequest.findMany({ where: { electionId, userId: user.id }, select: { status: true } }),
      ]);
      const block = this.blockOf(e, this.clock.now(), user, entry, mine);
      if (block) throw BLOCK[block]();
      const kind = body.kind ?? "NOT_ON_ROSTER";
      const r = await tx.eligibilityRequest.create({
        data: { electionId, userId: user.id, kind, reason: body.reason, createdAt: this.clock.now() },
        include: withDecision,
      });
      // 사유에는 개인 정보가 들어갈 수 있어 감사 로그에는 적지 않는다
      await this.audit.append({
        actorId: user.id, action: "eligibility.request", resourceType: "ELECTION", resourceId: electionId, detail: { requestId: r.id, kind },
      }, tx);
      return mineOf(r);
    });
  }

  async mine(user: RequestUser, electionId: string): Promise<MyRequestState> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const [entry, mine] = await Promise.all([
      this.entryOf(this.prisma, user, electionId),
      this.prisma.eligibilityRequest.findMany({ where: { electionId, userId: user.id }, orderBy: { createdAt: "desc" }, include: withDecision }),
    ]);
    const now = this.clock.now();
    const blockedBy = this.blockOf(e, now, user, entry, mine);
    return {
      electionTitle: e.status === "DRAFT" ? null : e.title,
      status: effectiveStatus(e, now),
      eligible: e.electorateMode === "OPEN" ? e.status !== "DRAFT" && !!user.studentId : !!entry && !entry.ineligibleAt,
      canRequest: blockedBy === null,
      blockedBy,
      deadline: e.closesAt,
      request: mine[0] ? mineOf(mine[0]) : null,
    };
  }

  /** 공개하는 숫자. 누가 신청했는지는 들어 있지 않다. */
  async summary(electionId: string): Promise<RequestSummary> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId }, select: { id: true, status: true, electorateMode: true, electorateTotal: true } });
    if (!e || e.status === "DRAFT") throw notFound("선거를 찾을 수 없습니다.");
    const [groups, electorate] = await Promise.all([
      this.prisma.eligibilityRequest.groupBy({ by: ["status", "kind"], where: { electionId }, _count: { _all: true } }),
      e.electorateMode === "OPEN" ? (e.electorateTotal ?? 0) : this.prisma.electorateEntry.count({ where: { electionId } }),
    ]);
    const out: RequestSummary = { approved: 0, rejected: 0, closed: 0, pending: 0, approvedByKind: {}, electorate };
    for (const g of groups) {
      const n = g._count._all;
      if (g.status === "APPROVED") {
        out.approved += n;
        out.approvedByKind[g.kind] = n;
      } else if (g.status === "REJECTED") out.rejected += n;
      else if (g.status === "CLOSED") out.closed += n;
      else out.pending += n;
    }
    return out;
  }

  // ── 심사 ──

  private reviewOf(r: ForReview, viewerId: string, now: Date, standing: boolean): ReviewItemDto {
    const mine = r.userId === viewerId;
    const approvals = r.action?.approvals.filter((a) => a.approve) ?? [];
    const approvedByMe = r.status === "PENDING" && approvals.some((a) => a.approverId === viewerId);
    return {
      ...mineOf(r),
      electionId: r.electionId, electionTitle: r.election.title, electionStatus: effectiveStatus(r.election, now), closesAt: r.election.closesAt,
      applicant: r.user,
      mine,
      approvable: r.status === "PENDING" && !mine && !approvedByMe && windowOf(r.election, now) === "OPEN" && standing,
      decidedBy: r.status === "PENDING" || r.status === "CLOSED" ? null : r.action?.approvals[0]?.approver.name ?? null,
      approvals: approvals.length,
      requiredApprovals: r.action?.requiredApprovals ?? approversOf(r.election.approvalRules, "MANUAL_APPROVAL"),
      approvedByMe,
    };
  }

  private async page(where: Prisma.EligibilityRequestWhereInput, viewerId: string, decidedLimit: number): Promise<ReviewItemDto[]> {
    const [pending, decided] = await Promise.all([
      this.prisma.eligibilityRequest.findMany({ where: { AND: [where, { status: "PENDING" }] }, orderBy: { createdAt: "asc" }, include: forReview }),
      this.prisma.eligibilityRequest.findMany({
        where: { AND: [where, { status: { not: "PENDING" } }] }, orderBy: { decidedAt: "desc" }, take: decidedLimit, include: forReview,
      }),
    ]);
    const now = this.clock.now();
    // 승인자가 여럿 필요한 선거에서는 확정 전부터 심사 권한이 있던 사람만 처리할 수 있다(선거마다 한 번만 따진다)
    const standing = new Map<string, Promise<boolean>>();
    const standingOn = (r: ForReview) => {
      if ((r.action?.requiredApprovals ?? approversOf(r.election.approvalRules, "MANUAL_APPROVAL")) <= 1) return Promise.resolve(true);
      if (!standing.has(r.electionId)) standing.set(r.electionId, this.rbac.heldSince(viewerId, "eligibility.review", { type: "ELECTION", id: r.electionId }, r.election.frozenAt ?? r.createdAt));
      return standing.get(r.electionId)!;
    };
    return Promise.all([...pending, ...decided].map(async (r) => this.reviewOf(r, viewerId, now, r.status === "PENDING" ? await standingOn(r) : false)));
  }

  /** 내 권한(eligibility.review)이 닿는 선거들의 신청. 권한이 없으면 빈 목록. */
  async inbox(user: RequestUser): Promise<ReviewItemDto[]> {
    const or: Prisma.ElectionWhereInput[] = [];
    for (const g of await this.rbac.activeGrants(user.id)) {
      if (!grantAllows(g, "eligibility.review")) continue;
      if (g.resourceType === "SYSTEM") or.push({});
      else if (!g.resourceId) continue;
      else if (g.resourceType === "ORGANIZATION") or.push({ orgId: g.resourceId });
      else if (g.resourceType === "ELECTION_EVENT") or.push({ eventId: g.resourceId });
      else if (g.resourceType === "ELECTION") or.push({ id: g.resourceId });
    }
    if (or.length === 0) return [];
    return this.page({ election: { OR: or } }, user.id, RECENT_DECIDED);
  }

  listFor(user: RequestUser, electionId: string): Promise<ReviewItemDto[]> {
    return this.page({ electionId }, user.id, 500);
  }

  /**
   * 승인 또는 반려.
   *
   * 승인자 수(approvalRules.MANUAL_APPROVAL, 기본 1)만큼 서로 다른 심사자가 승인해야 명부에 들어간다. 수가 차기 전에는 신청이
   * 대기 상태로 남고 응답의 status 가 PENDING 이다. 한 사람이라도 반려하면 그 자리에서 반려된다. 신청자는 자기 신청을 처리할 수 없다.
   *
   * 마지막 승인 때 한 트랜잭션에서: 선거인 명부에 한 줄(출처 APPROVAL, 계정 연결) → 처리 기록(PendingAction + Approval) → 신청 상태 →
   * 투표율 스냅숏의 선거인 수 +1 → 감사 로그. 선거인 수는 어디서나 명부의 행 수로 세므로(투표율·진행 현황·집계 결과)
   * 승인된 사람은 분모에 그대로 들어간다. 확정 때 공개한 명부 해시(rosterHash)는 확정 시점의 명부를 가리키는 값이라 바꾸지 않고,
   * 그 뒤의 추가는 감사 로그와 summary 의 건수로 드러낸다.
   */
  async decide(user: RequestUser, electionId: string, requestId: string, approve: boolean, note: string): Promise<DecisionResponse> {
    const action = approve ? "eligibility.approve" : "eligibility.reject";
    const pre = await this.prisma.eligibilityRequest.findFirst({
      where: { id: requestId, electionId },
      select: { userId: true, createdAt: true, action: { select: { requiredApprovals: true } }, election: { select: { frozenAt: true, approvalRules: true } } },
    });
    if (!pre) throw notFound("신청을 찾을 수 없습니다.");
    if (pre.userId === user.id) {
      await this.audit.append({
        actorId: user.id, action: `${action}.denied`, resourceType: "ELECTION", resourceId: electionId, detail: { requestId, reason: "SELF" },
      });
      throw forbidden("자기 자신의 신청은 처리할 수 없습니다.", "SELF_REVIEW");
    }
    // 승인자가 여럿 필요한 선거: 승인자 수는 확정할 때 잠기므로, 확정한 뒤에 새로 받은 심사 권한으로는 처리할 수 없다.
    // (그러지 않으면 권한을 줄 수 있는 관리자 한 명이 심사자를 새로 세워 필요한 수를 혼자 채울 수 있다.)
    const needed = pre.action?.requiredApprovals ?? approversOf(pre.election.approvalRules, "MANUAL_APPROVAL");
    if (needed > 1 && !(await this.rbac.heldSince(user.id, "eligibility.review", { type: "ELECTION", id: electionId }, pre.election.frozenAt ?? pre.createdAt))) {
      await this.audit.append({
        actorId: user.id, action: `${action}.denied`, resourceType: "ELECTION", resourceId: electionId, detail: { requestId, reason: "NOT_STANDING" },
      });
      throw forbidden("선거를 확정한 뒤에 받은 권한으로는 이 신청을 처리할 수 없습니다. 확정할 때부터 심사 권한이 있던 사람이 처리해 주세요.", "APPROVER_NOT_STANDING");
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const e = await this.lock(tx, electionId);
        const now = this.clock.now();
        const r = await tx.eligibilityRequest.findFirst({ where: { id: requestId, electionId }, include: { user: true, action: { include: { approvals: true } } } });
        if (!r) throw notFound("신청을 찾을 수 없습니다.");
        if (r.status !== "PENDING") throw conflict("REQUEST_ALREADY_DECIDED", "이미 처리된 신청입니다.");
        const earlier = r.action?.approvals ?? [];
        if (earlier.some((a) => a.approverId === user.id)) throw conflict("ALREADY_APPROVED", "이미 승인한 신청입니다. 다른 심사자의 승인을 기다리고 있습니다.");
        // 승인자 수는 첫 승인 때 정해 그 신청이 끝날 때까지 쓴다(확정 뒤에는 설정이 바뀌지 않는다)
        const required = r.action?.requiredApprovals ?? approversOf(e.approvalRules, "MANUAL_APPROVAL");
        const approvals = earlier.filter((a) => a.approve).length + (approve ? 1 : 0);
        const final = !approve || approvals >= required;

        let entryId: string | null = null;
        let electorate: number | undefined;
        if (approve) {
          const w = windowOf(e, now);
          if (w === "NOT_FROZEN") throw BLOCK.ELECTION_NOT_FROZEN();
          if (w === "CLOSED") throw conflict("APPROVAL_CLOSED", "투표가 끝난 선거에는 선거인을 추가할 수 없습니다. 반려로 처리해 주세요.");
          if (!r.user.studentId) throw unprocessable("STUDENT_ID_REQUIRED", "신청자의 학번이 확인되지 않아 명부에 넣을 수 없습니다.");
          const exists = await tx.electorateEntry.findUnique({ where: { electionId_studentId: { electionId, studentId: r.user.studentId } }, select: { id: true } });
          if (exists) throw conflict("ALREADY_ON_ROSTER", "신청자가 이미 선거인 명부에 있습니다. 반려로 처리해 주세요.");
        }
        if (approve && final) {
          const before = await tx.electorateEntry.count({ where: { electionId } });
          const entry = await tx.electorateEntry.create({
            data: {
              electionId, studentId: r.user.studentId!, name: r.user.name, email: r.user.email, category: e.categoryFilter,
              source: "APPROVAL", userId: r.userId,
            },
          });
          entryId = entry.id;
          electorate = before + 1;
          // 이미 계산해 둔 투표율이 있으면 분모만 맞춘다(투표자 수는 정해진 주기에만 다시 센다)
          await tx.turnoutSnapshot.updateMany({ where: { electionId }, data: { electorate } });
          // 비워 둔 명부에 사람이 생기면 투표가 열릴 수 있다
          await tx.election.updateMany({ where: { id: electionId, electorateEmpty: true }, data: { electorateEmpty: false } });
        }

        const state = !final ? "PENDING" : approve ? "EXECUTED" : "REJECTED";
        const payload = { op: "ELECTORATE_ADD", requestId, entryId };
        const done = r.action
          ? await tx.pendingAction.update({
              where: { id: r.action.id },
              data: { status: state, payload, executedAt: state === "EXECUTED" ? now : null, approvals: { create: { approverId: user.id, approve, note, createdAt: now } } },
            })
          : await tx.pendingAction.create({
              data: {
                electionId, kind: "MANUAL_APPROVAL", payload, proposerId: r.userId, requiredApprovals: required, status: state, createdAt: now,
                executedAt: state === "EXECUTED" ? now : null,
                approvals: { create: { approverId: user.id, approve, note, createdAt: now } },
              },
            });
        await tx.eligibilityRequest.update({
          where: { id: requestId },
          data: final ? { status: approve ? "APPROVED" : "REJECTED", decidedAt: now, actionId: done.id } : { actionId: done.id },
        });
        await this.audit.append({
          actorId: user.id, action, resourceType: "ELECTION", resourceId: electionId,
          detail: {
            requestId, actionId: done.id, kind: r.kind,
            ...(required > 1 ? { approvals, requiredApprovals: required, status: state } : {}),
            ...(approve && final ? { entryId, source: "APPROVAL", electorateBefore: electorate! - 1, electorate: electorate! } : {}),
          },
        }, tx);
        return {
          id: requestId, status: !final ? "PENDING" : approve ? "APPROVED" : "REJECTED",
          ...(required > 1 ? { approvals, requiredApprovals: required } : {}),
          ...(approve && final ? { electorate } : {}),
        };
      });
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("ALREADY_ON_ROSTER", "신청자가 이미 선거인 명부에 있거나 같은 심사자의 승인이 이미 있습니다.");
      throw err;
    }
  }
}
