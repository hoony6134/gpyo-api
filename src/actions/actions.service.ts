import { Injectable } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { conflict, forbidden, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService } from "../common/prisma.service.js";
import { ElectionsService } from "../elections/elections.service.js";
import { type ActionPayload, KIND_PERMISSION, LIFECYCLE_KINDS, type LifecycleKind, LifecycleService, permissionFor } from "../elections/lifecycle.service.js";
import { approvalsBeyondProposer, effectiveStatus } from "../elections/status.js";
import type { Permission } from "../rbac/permissions.js";
import { grantAllows, RbacService } from "../rbac/rbac.service.js";
import type { ActionChangeDto, ActionResponse, PendingActionDto } from "./dto.js";

/** 승인을 기다리는 시간. 지나면 만료로 처리한다. */
export const ACTION_TTL_MS = 72 * 3_600_000;
const RECENT = 30;
const TX_LONG = { timeout: 60_000, maxWait: 15_000 };

const include = {
  proposer: { select: { name: true } },
  election: { select: { title: true, frozenAt: true } },
  approvals: { orderBy: { createdAt: "asc" }, include: { approver: { select: { name: true } } } },
} satisfies Prisma.PendingActionInclude;
type Row = Prisma.PendingActionGetPayload<{ include: typeof include }>;

const isLifecycle = (k: string): k is LifecycleKind => (LIFECYCLE_KINDS as readonly string[]).includes(k);

/** 명부의 사람(학번·이름)을 볼 수 있는 권한. 이 가운데 하나도 없는 사람에게는 명부를 바꾸는 요청의 대상과 사유를 가린다. */
const PEOPLE_PERMISSIONS: readonly Permission[] = ["electorate.view", "eligibility.review", "election.edit"];
const NO_PEOPLE = { studentId: null, name: null, category: null, was: null, rosterLabel: null, categoryFilter: null };

/** 승인하는 사람이 볼 명부 변경 내용. 선거인 제외와 투표 시작 전 명부 수정에만 있다. */
const changeOf = (kind: string, p: ActionPayload): ActionChangeDto | null => {
  if (kind !== "ROSTER_CHANGE_AFTER_FREEZE") return null;
  const none = { studentId: null, name: null, category: null, was: null, rosterLabel: null, categoryFilter: null };
  // 참여자 무효 표시: 승인하는 사람은 참여자 화면에서 대상을 본다. 여기에는 몇 명인지만 싣는다.
  if (p.mark) return { op: p.mark === "INVALID" ? "MARK_INVALID" : "MARK_VALID", ...none, count: p.entryIds?.length ?? 0 };
  if (!p.op) return { op: "EXCLUDE", studentId: p.studentId ?? null, name: null, category: null, was: null, rosterLabel: null, categoryFilter: null };
  return {
    op: p.op, studentId: p.studentId ?? null, name: p.name ?? null, category: p.category ?? null, was: p.was ?? null,
    rosterLabel: p.rosterLabel ?? null, categoryFilter: p.categoryFilter ?? null,
  };
};

/**
 * 다자 승인 (DESIGN 7.4). 선거 설정(approvalRules)에서 승인자 수가 2 이상인 행위는 바로 실행하지 않고 PendingAction 으로 남긴다.
 * 그 행위의 권한을 가진 다른 사람이 필요한 수만큼 승인하면 마지막 승인과 같은 트랜잭션에서 실행한다.
 * 발의자는 자기 요청을 승인할 수 없고, 한 사람이라도 반려하면 끝난다. 72시간 안에 모이지 않으면 만료된다.
 *
 * 승인자 수는 선거를 확정할 때 잠기므로 승인할 사람들도 그때 정해진다: 확정한 뒤에 새로 받은 권한으로는 승인도 반려도 할 수 없다.
 * 그러지 않으면 권한을 줄 수 있는 관리자 한 명이 발의한 뒤 승인할 사람을 새로 세워 필요한 수를 혼자 채울 수 있다.
 */
@Injectable()
export class ActionsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly elections: ElectionsService,
    private readonly lifecycle: LifecycleService,
  ) {}

  /**
   * seesPeople: 보는 사람이 명부의 사람을 볼 수 있는가(PEOPLE_PERMISSIONS 가운데 하나를 가졌거나 자기가 발의했다).
   * 아니면 명부를 바꾸는 요청에서 학번·이름·분류와 사유를 뺀다: 참관인은 명부를 볼 수 없는데, 요청 목록으로 개별 학생을 보게 되면 안 된다.
   */
  private dto(a: Row, viewerId: string, canAct: boolean, seesPeople: boolean): PendingActionDto {
    const p = a.payload as ActionPayload;
    const yes = a.approvals.filter((x) => x.approve);
    const mine = a.proposerId === viewerId;
    const full = changeOf(a.kind, p);
    const redacted = full !== null && !seesPeople && !mine;
    return {
      id: a.id, electionId: a.electionId, electionTitle: a.election.title, kind: a.kind, status: a.status,
      reason: redacted ? "" : (p.reason ?? ""), closesAt: p.closesAt ?? null,
      change: redacted ? { op: full.op, ...(full.count !== undefined ? { count: full.count } : {}), ...NO_PEOPLE } : full,
      redacted,
      proposerId: a.proposerId, proposerName: a.proposer.name,
      requiredApprovals: a.requiredApprovals, approvalCount: yes.length,
      approvals: a.approvals.map((x) => ({ approverId: x.approverId, approverName: x.approver.name, approve: x.approve, note: x.note, at: x.createdAt })),
      createdAt: a.createdAt, expiresAt: a.expiresAt, executedAt: a.executedAt,
      mine,
      canDecide: a.status === "PENDING" && !mine && canAct && !a.approvals.some((x) => x.approverId === viewerId),
    };
  }

  /** 기한이 지난 요청을 만료로 바꾼다. 요청마다 감사 로그 한 줄. */
  private async expireStale(where: Prisma.PendingActionWhereInput): Promise<void> {
    const now = this.clock.now();
    const stale = await this.prisma.pendingAction.findMany({
      where: { AND: [where, { status: "PENDING", expiresAt: { lte: now } }] }, select: { id: true, electionId: true, kind: true },
    });
    for (const s of stale) {
      await this.prisma.$transaction(async (tx) => {
        const changed = await tx.pendingAction.updateMany({ where: { id: s.id, status: "PENDING" }, data: { status: "EXPIRED" } });
        if (changed.count !== 1) return;
        await this.audit.append({ actorId: null, action: "action.expire", resourceType: "ELECTION", resourceId: s.electionId, detail: { actionId: s.id, kind: s.kind } }, tx);
      });
    }
  }

  /**
   * 행위를 발의한다. 승인이 더 필요 없으면 바로 실행하고(action: null), 필요하면 대기 요청을 만든다.
   * 호출하는 쪽(컨트롤러)이 그 행위의 권한을 이미 확인했다.
   */
  async run(user: RequestUser, electionId: string, kind: LifecycleKind, body: Record<string, unknown>): Promise<ActionResponse> {
    const payload = this.lifecycle.parse(kind, body);
    await this.expireStale({ electionId, kind });
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, electionId);
      const now = this.clock.now();
      await this.lifecycle.check(tx, kind, e, payload, now);
      // 초안을 버리거나 초안의 명부를 고치는 일에는 승인을 걸지 않는다. 초안에서 승인을 거치는 것은 확정뿐이다.
      const need = e.status === "DRAFT" && kind !== "FREEZE" ? 0 : approvalsBeyondProposer(e.approvalRules, kind);
      if (need === 0) {
        const extra = await this.lifecycle.execute(tx, kind, e, payload, { actorId: user.id, actionId: null, now, approverIds: [] });
        const after = await tx.election.findUniqueOrThrow({ where: { id: electionId } });
        return { id: electionId, status: effectiveStatus(after, now), action: null, ...extra };
      }
      // 같은 종류의 요청은 한 번에 하나만 둔다. 명부 수정은 사람마다 따로 요청하므로 여러 건을 함께 둘 수 있다.
      const pending = payload.op || payload.mark ? null : await tx.pendingAction.findFirst({ where: { electionId, kind, status: "PENDING" }, select: { id: true } });
      if (pending) throw conflict("ACTION_PENDING", "같은 요청이 이미 승인을 기다리고 있습니다.");
      const created = await tx.pendingAction.create({
        data: {
          electionId, kind, payload: payload as Prisma.InputJsonObject, proposerId: user.id, requiredApprovals: need,
          createdAt: now, expiresAt: new Date(now.getTime() + ACTION_TTL_MS),
        },
        include,
      });
      await this.audit.append({
        actorId: user.id, action: "action.propose", resourceType: "ELECTION", resourceId: electionId,
        detail: { actionId: created.id, kind, requiredApprovals: need, ...(payload.closesAt ? { closesAt: payload.closesAt } : {}), ...(payload.op ? { op: payload.op } : {}), ...(payload.mark ? { mark: payload.mark, count: payload.entryIds?.length ?? 0 } : {}) },
      }, tx);
      return { id: electionId, status: effectiveStatus(e, now), action: this.dto(created, user.id, true, true) };
    }, TX_LONG);
  }

  private async load(electionId: string, actionId: string) {
    const a = await this.prisma.pendingAction.findFirst({
      where: { id: actionId, electionId }, select: { kind: true, proposerId: true, payload: true, createdAt: true, election: { select: { frozenAt: true } } },
    });
    if (!a || !isLifecycle(a.kind)) throw notFound("요청을 찾을 수 없습니다.");
    return { kind: a.kind, proposerId: a.proposerId, permission: permissionFor(a.kind, a.payload), since: a.election.frozenAt ?? a.createdAt };
  }

  /** 승인할 자격: 선거를 확정하기 전부터(확정 시각이 없으면 요청이 올라오기 전부터) 그 행위의 권한을 갖고 있었는가 */
  private standing(userId: string, a: { kind: LifecycleKind; payload: Prisma.JsonValue; electionId: string; createdAt: Date; election: { frozenAt: Date | null } }): Promise<boolean> {
    return this.rbac.heldSince(userId, permissionFor(a.kind, a.payload), { type: "ELECTION", id: a.electionId }, a.election.frozenAt ?? a.createdAt);
  }

  /** 승인 또는 반려. 필요한 수가 차면 같은 트랜잭션에서 실행한다. 실행할 수 없게 된 요청은 승인이 실패하고 대기 상태로 남는다. */
  async decide(user: RequestUser, electionId: string, actionId: string, approve: boolean, note: string): Promise<ActionResponse> {
    const pre = await this.load(electionId, actionId);
    await this.rbac.require(user.id, pre.permission, { type: "ELECTION", id: electionId });
    const verb = approve ? "action.approve" : "action.reject";
    if (pre.proposerId === user.id) {
      await this.audit.append({ actorId: user.id, action: `${verb}.denied`, resourceType: "ELECTION", resourceId: electionId, detail: { actionId, reason: "SELF" } });
      throw forbidden("자신이 발의한 요청은 스스로 처리할 수 없습니다.", "SELF_APPROVAL");
    }
    if (!(await this.rbac.heldSince(user.id, pre.permission, { type: "ELECTION", id: electionId }, pre.since))) {
      await this.audit.append({ actorId: user.id, action: `${verb}.denied`, resourceType: "ELECTION", resourceId: electionId, detail: { actionId, reason: "NOT_STANDING" } });
      throw forbidden("선거를 확정한 뒤에 받은 권한으로는 승인하거나 반려할 수 없습니다. 확정할 때부터 권한이 있던 사람이 처리해 주세요.", "APPROVER_NOT_STANDING");
    }
    await this.expireStale({ id: actionId });
    try {
      return await this.prisma.$transaction(async (tx) => {
        const e = await this.elections.lock(tx, electionId);
        const now = this.clock.now();
        const a = await tx.pendingAction.findUniqueOrThrow({ where: { id: actionId }, include: { approvals: true } });
        if (a.status !== "PENDING") throw conflict("ACTION_ALREADY_DECIDED", a.status === "EXPIRED" ? "승인 기한이 지난 요청입니다." : "이미 처리된 요청입니다.");
        if (a.approvals.some((x) => x.approverId === user.id)) throw conflict("ALREADY_APPROVED", "이미 승인한 요청입니다.");
        await tx.approval.create({ data: { actionId, approverId: user.id, approve, note, createdAt: now } });
        const kind = pre.kind;
        const approverIds = [...a.approvals.filter((x) => x.approve).map((x) => x.approverId), ...(approve ? [user.id] : [])];
        let extra: Record<string, unknown> = {};
        let status: "PENDING" | "EXECUTED" | "REJECTED" = "PENDING";
        if (!approve) status = "REJECTED";
        else if (approverIds.length >= a.requiredApprovals) {
          const payload = a.payload as ActionPayload;
          await this.lifecycle.check(tx, kind, e, payload, now);
          // 실행 기록의 행위자는 발의자다. 승인한 사람들은 approverIds 로 함께 남는다.
          extra = await this.lifecycle.execute(tx, kind, e, payload, { actorId: a.proposerId, actionId, now, approverIds });
          status = "EXECUTED";
        }
        if (status !== "PENDING") await tx.pendingAction.update({ where: { id: actionId }, data: { status, executedAt: status === "EXECUTED" ? now : null } });
        await this.audit.append({
          actorId: user.id, action: verb, resourceType: "ELECTION", resourceId: electionId,
          detail: { actionId, kind, approvals: approverIds.length, requiredApprovals: a.requiredApprovals, status },
        }, tx);
        const after = await tx.election.findUniqueOrThrow({ where: { id: electionId } });
        const row = await tx.pendingAction.findUniqueOrThrow({ where: { id: actionId }, include });
        return { id: electionId, status: effectiveStatus(after, now), action: this.dto(row, user.id, true, true), ...extra };
      }, TX_LONG);
    } catch (err) {
      if (isUniqueViolation(err)) throw conflict("ALREADY_APPROVED", "이미 승인한 요청입니다.");
      throw err;
    }
  }

  /** 발의자가 자기 요청을 거둔다. */
  async withdraw(user: RequestUser, electionId: string, actionId: string): Promise<ActionResponse> {
    const pre = await this.load(electionId, actionId);
    if (pre.proposerId !== user.id) throw forbidden("발의한 사람만 요청을 거둘 수 있습니다.", "NOT_PROPOSER");
    await this.expireStale({ id: actionId });
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, electionId);
      const changed = await tx.pendingAction.updateMany({ where: { id: actionId, status: "PENDING" }, data: { status: "WITHDRAWN" } });
      if (changed.count !== 1) throw conflict("ACTION_ALREADY_DECIDED", "이미 처리된 요청입니다.");
      await this.audit.append({ actorId: user.id, action: "action.withdraw", resourceType: "ELECTION", resourceId: electionId, detail: { actionId, kind: pre.kind } }, tx);
      const row = await tx.pendingAction.findUniqueOrThrow({ where: { id: actionId }, include });
      return { id: electionId, status: effectiveStatus(e, this.clock.now()), action: this.dto(row, user.id, true, true) };
    });
  }

  private async page(
    where: Prisma.PendingActionWhereInput, user: RequestUser, canAct: (a: Row) => boolean | Promise<boolean>, seesPeople: (a: Row) => boolean | Promise<boolean>,
  ): Promise<PendingActionDto[]> {
    const kinds = { kind: { in: [...LIFECYCLE_KINDS] } };
    await this.expireStale({ AND: [where, kinds] });
    const [pending, recent] = await Promise.all([
      this.prisma.pendingAction.findMany({ where: { AND: [where, kinds, { status: "PENDING" }] }, orderBy: { createdAt: "asc" }, include }),
      this.prisma.pendingAction.findMany({ where: { AND: [where, kinds, { status: { not: "PENDING" } }] }, orderBy: { createdAt: "desc" }, take: RECENT, include }),
    ]);
    return Promise.all([...pending, ...recent].map(async (a) => this.dto(a, user.id, await canAct(a), await seesPeople(a))));
  }

  /** 한 선거의 요청: 대기 중인 것 전부와 최근에 끝난 것. 그 선거의 관리 화면을 볼 수 있는 사람에게 보인다. */
  async listFor(user: RequestUser, electionId: string): Promise<PendingActionDto[]> {
    const perms = await this.rbac.permissionsOn(user.id, { type: "ELECTION", id: electionId });
    if (!Object.values(KIND_PERMISSION).some((p) => perms.has(p)) && !perms.has("audit.view") && !perms.has("turnout.view_aggregate")) {
      await this.audit.append({ actorId: user.id, action: "action.list.denied", resourceType: "ELECTION", resourceId: electionId });
      throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    const seesPeople = PEOPLE_PERMISSIONS.some((p) => perms.has(p));
    return this.page(
      { electionId }, user,
      async (a) => isLifecycle(a.kind) && perms.has(permissionFor(a.kind, a.payload)) && (await this.standing(user.id, { ...a, kind: a.kind })),
      () => seesPeople,
    );
  }

  /** 내가 승인할 수 있는 모든 선거의 요청과 내가 발의한 요청. */
  async inbox(user: RequestUser): Promise<PendingActionDto[]> {
    const grants = await this.rbac.activeGrants(user.id);
    const or: Prisma.PendingActionWhereInput[] = [{ proposerId: user.id }];
    for (const kind of LIFECYCLE_KINDS) {
      for (const g of grants) {
        if (!grantAllows(g, KIND_PERMISSION[kind])) continue;
        if (g.resourceType === "SYSTEM") or.push({ kind });
        else if (!g.resourceId) continue;
        else if (g.resourceType === "ORGANIZATION") or.push({ kind, election: { orgId: g.resourceId } });
        else if (g.resourceType === "ELECTION_EVENT") or.push({ kind, election: { eventId: g.resourceId } });
        else if (g.resourceType === "ELECTION") or.push({ kind, electionId: g.resourceId });
      }
    }
    // 목록에 든 것은 내가 발의했거나 내 권한이 닿는 것뿐이다. 발의한 것은 dto 가 canDecide 를 꺼 준다.
    // 명부 수정은 같은 종류(확정 후 명부 변경) 안에서도 선거를 고치는 권한이 따로 있어야 승인할 수 있다.
    // 여기에 든 명부 요청은 내가 발의했거나 자격 심사 권한(eligibility.review)이 닿는 것이므로 대상을 가리지 않는다.
    return this.page({ OR: or }, user, async (a) =>
      isLifecycle(a.kind) && (await this.standing(user.id, { ...a, kind: a.kind }))
      && ((a.payload as ActionPayload).op ? this.rbac.can(user.id, "election.edit", { type: "ELECTION", id: a.electionId }) : true), () => true);
  }
}
