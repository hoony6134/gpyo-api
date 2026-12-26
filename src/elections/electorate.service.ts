import { Injectable } from "@nestjs/common";
import type { Election, Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";
import { RbacService } from "../rbac/rbac.service.js";
import { contentHash } from "../rosters/roster-parser.js";
import { SMALL_ELECTORATE } from "./elections.service.js";
import { expireFreezeRequest } from "./freeze-request.js";
import { approvalsBeyondProposer, effectiveStatus, type Rules } from "./status.js";

/** 투표 시작 전에 선거인 명부에 할 수 있는 일 */
export const ELECTORATE_OPS = ["ADD", "UPDATE", "REMOVE", "RETAKE", "CLEAR"] as const;
export type ElectorateOp = (typeof ELECTORATE_OPS)[number];

/** PendingAction.payload 에 담기는 명부 변경. 승인하는 사람이 무엇을 바꾸는지 볼 수 있게 대상의 학번과 이름도 함께 둔다. */
export type ElectorateChange = {
  op: ElectorateOp;
  entryId?: string;
  studentId?: string;
  name?: string;
  category?: string | null;
  /** UPDATE: 바꾸기 전 값 */
  was?: { name: string; category: string | null };
  groupVersionId?: string;
  categoryFilter?: string | null;
  /** RETAKE: 가져올 명단의 이름과 버전 */
  rosterLabel?: string;
};

/** 승인받은 참여 현황 열람이 유효한 시간 */
export const PARTICIPATION_ACCESS_MS = 24 * 3_600_000;
export const PARTICIPATION_FILTERS = ["all", "pending", "done"] as const;
export type ParticipationFilter = (typeof PARTICIPATION_FILTERS)[number];

const NAME_MAX = 100;
const CATEGORY_MAX = 50;
const PAGE_MAX = 200;

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const locked = (code: string, message: string) => conflict(code, message);
/** 명부 없는 선거에는 고칠 명부가 없다 */
export const openElectorate = () => conflict("OPEN_ELECTORATE", "로그인한 모든 사용자가 참여하는 선거에는 선거인 명부가 없습니다.");
const paging = (offsetQ: unknown, limitQ: unknown) => ({
  offset: Math.max(Math.floor(Number(offsetQ)) || 0, 0),
  limit: Math.min(Math.max(Math.floor(Number(limitQ)) || 50, 1), PAGE_MAX),
});
const search = (q: string): Prisma.ElectorateEntryWhereInput =>
  q ? { OR: [{ studentId: { contains: q } }, { name: { contains: q, mode: "insensitive" } }] } : {};

/**
 * 선거인 명부(ElectorateEntry)를 다루는 일.
 *
 * 수정 (투표 시작 전): 초안과, 확정했지만 아직 열리지 않은 선거에서만 한다. 투표권이 한 장이라도 나갔으면 거부한다.
 * 선거 행을 잠근 트랜잭션 안에서 명부, 명부 해시, 투표율 분모를 함께 맞춘다. 투표권 발급은 같은 행을 공유 잠금으로 잡으므로
 * 수정과 발급이 겹치면 하나가 끝난 뒤에 다른 하나가 진행되고, 수정이 끝난 시점에 발급이 있었으면 수정이 취소된다.
 *
 * 참여 현황: 누가 투표권을 받았는지(기명투표는 누가 투표했는지)만 알려 준다. 어떤 표를 냈는지는 이 서버가 알지 못한다.
 */
@Injectable()
export class ElectorateService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly config: AppConfig,
  ) {}

  // ── 수정 ──

  /** 요청 본문에서 변경 내용을 추려 검증한다. */
  parse(body: Record<string, unknown>): ElectorateChange {
    const op = body.op as ElectorateOp;
    const category = (v: unknown) => {
      const c = text(v);
      if (c.length > CATEGORY_MAX) throw badRequest(`분류는 ${CATEGORY_MAX}자까지 적을 수 있습니다.`, "VALIDATION_FAILED");
      return c || null;
    };
    const name = (v: unknown) => {
      const n = text(v);
      if (!n) throw badRequest("이름을 적어 주세요.", "VALIDATION_FAILED");
      if (n.length > NAME_MAX) throw badRequest(`이름은 ${NAME_MAX}자까지 적을 수 있습니다.`, "VALIDATION_FAILED");
      return n;
    };
    const entryId = () => {
      const id = text(body.entryId);
      if (!id) throw badRequest("고칠 선거인을 골라 주세요.", "VALIDATION_FAILED");
      return id;
    };
    const shown = { ...(text(body.studentId) ? { studentId: text(body.studentId) } : {}) };
    switch (op) {
      case "ADD": {
        const studentId = text(body.studentId);
        if (!this.config.undergradRegex.test(studentId)) throw badRequest("학부생 학번 형식이 아닙니다.", "INVALID_STUDENT_ID");
        return { op, studentId, name: name(body.name), category: category(body.category) };
      }
      case "UPDATE": {
        const was = body.was as ElectorateChange["was"] | undefined;
        return { op, entryId: entryId(), ...shown, name: name(body.name), category: category(body.category), ...(was ? { was } : {}) };
      }
      case "REMOVE":
        return { op, entryId: entryId(), ...shown, ...(text(body.name) ? { name: text(body.name) } : {}) };
      case "RETAKE": {
        const groupVersionId = text(body.groupVersionId);
        return {
          op,
          ...(groupVersionId ? { groupVersionId } : {}),
          ...(body.categoryFilter === undefined ? {} : { categoryFilter: category(body.categoryFilter) }),
          ...(text(body.rosterLabel) ? { rosterLabel: text(body.rosterLabel) } : {}),
        };
      }
      case "CLEAR":
        return { op };
      default:
        throw badRequest("할 수 없는 명부 변경입니다.", "VALIDATION_FAILED");
    }
  }

  /**
   * 발의하기 전에: 명단을 쓸 권한을 확인하고(RETAKE), 승인하는 사람이 볼 수 있게 대상의 학번·이름을 본문에 채운다.
   * 명부를 통째로 지울 때는 선거 제목을 정확히 적어야 한다.
   */
  async prepare(user: RequestUser, electionId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const e = await this.prisma.election.findUnique({ where: { id: electionId }, select: { orgId: true, title: true, groupVersionId: true } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const out: Record<string, unknown> = { ...body };
    delete out.was;
    delete out.rosterLabel;
    if (body.op === "UPDATE" || body.op === "REMOVE") {
      const entry = await this.prisma.electorateEntry.findFirst({ where: { id: text(body.entryId), electionId } });
      if (!entry) throw notFound("선거인을 찾을 수 없습니다.");
      out.studentId = entry.studentId;
      if (body.op === "REMOVE") out.name = entry.name;
      else out.was = { name: entry.name, category: entry.category };
    }
    if (body.op === "RETAKE") {
      const versionId = text(body.groupVersionId) || e.groupVersionId;
      if (!versionId) throw unprocessable("NO_ROSTER", "선거인 명부로 쓸 명단을 지정해 주세요.");
      const v = await this.prisma.groupVersion.findUnique({ where: { id: versionId }, include: { group: true } });
      if (!v || v.group.orgId !== e.orgId) throw notFound("명단 버전을 찾을 수 없습니다.");
      await this.rbac.require(user.id, "group.use", { type: "GROUP", id: v.groupId });
      out.groupVersionId = v.id;
      out.rosterLabel = `${v.group.name} v${v.version}`;
    }
    if (body.op === "CLEAR" && text(body.title) !== e.title.trim()) {
      throw badRequest("선거 제목을 정확히 적어야 명부를 비울 수 있습니다.", "TITLE_MISMATCH");
    }
    return out;
  }

  /** 지금 명부를 고칠 수 있는지. 투표가 시작됐거나 투표권이 나갔으면 고칠 수 없다. */
  async check(tx: Tx, e: Election, c: ElectorateChange, now: Date): Promise<void> {
    if (e.electorateMode === "OPEN") throw openElectorate();
    const status = effectiveStatus(e, now);
    if (status !== "DRAFT" && status !== "FROZEN") {
      throw locked("ELECTORATE_LOCKED", "투표가 시작된 뒤에는 선거인 명부를 고칠 수 없습니다. 추가는 이의신청 심사로, 제외는 선거인 제외로 해 주세요.");
    }
    await this.assertNoTokens(tx, e.id);
    if (e.electorateTakenAt === null && (c.op === "ADD" || c.op === "UPDATE" || c.op === "REMOVE")) {
      throw conflict("NO_ELECTORATE_SNAPSHOT", "아직 선거인 명부를 만들지 않았습니다. 먼저 명단에서 가져와 주세요.");
    }
    if (c.op === "ADD") {
      const exists = await tx.electorateEntry.findUnique({ where: { electionId_studentId: { electionId: e.id, studentId: c.studentId! } }, select: { id: true } });
      if (exists) throw conflict("ALREADY_ON_ROSTER", "이미 선거인 명부에 있는 학번입니다.");
    }
    if (c.op === "UPDATE" || c.op === "REMOVE") {
      const entry = await tx.electorateEntry.findFirst({ where: { id: c.entryId!, electionId: e.id }, select: { id: true } });
      if (!entry) throw new ApiError(404, "NOT_ON_ROSTER", "선거인 명부에 없는 사람입니다.");
    }
    if (c.op === "RETAKE") await this.rosterMembers(tx, e, c);
  }

  private async assertNoTokens(tx: Tx, electionId: string): Promise<void> {
    const issued = await tx.electorateEntry.count({ where: { electionId, tokenIssuedAt: { not: null } } });
    if (issued > 0) throw locked("TOKENS_ISSUED", "이미 투표권이 발급된 선거의 명부는 고칠 수 없습니다.");
  }

  private async rosterMembers(tx: Tx, e: Election, c: ElectorateChange) {
    const versionId = c.groupVersionId ?? e.groupVersionId;
    if (!versionId) throw unprocessable("NO_ROSTER", "선거인 명부로 쓸 명단을 지정해 주세요.");
    const version = await tx.groupVersion.findUnique({ where: { id: versionId }, include: { group: { select: { orgId: true } } } });
    if (!version || version.group.orgId !== e.orgId) throw notFound("명단 버전을 찾을 수 없습니다.");
    const categoryFilter = c.categoryFilter === undefined ? e.categoryFilter : c.categoryFilter;
    const members = await tx.groupMember.findMany({ where: { versionId, ...(categoryFilter ? { category: categoryFilter } : {}) } });
    if (members.length === 0) throw unprocessable("EMPTY_ELECTORATE", "선거인이 한 명도 없습니다.");
    return { versionId, categoryFilter, members };
  }

  /**
   * 실행. 명부를 바꾸고 선거인 수, 명부 해시, 투표율 분모를 같은 트랜잭션에서 맞춘다.
   * 감사 로그에는 건수와 행 id, 해시만 남긴다. 이름과 학번은 적지 않는다.
   */
  async execute(
    tx: Tx, e: Election, c: ElectorateChange, now: Date, log: (action: string, detail: Record<string, unknown>) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const electionId = e.id;
    const before = await tx.electorateEntry.count({ where: { electionId } });
    const detail: Record<string, unknown> = {};
    const patch: Prisma.ElectionUpdateInput = {};
    switch (c.op) {
      case "ADD": {
        const entry = await tx.electorateEntry.create({
          data: { electionId, studentId: c.studentId!, name: c.name!, category: c.category ?? null, source: "MANUAL" },
        });
        detail.entryId = entry.id;
        break;
      }
      case "UPDATE": {
        const changed = await tx.electorateEntry.updateMany({ where: { id: c.entryId!, electionId, tokenIssuedAt: null }, data: { name: c.name!, category: c.category ?? null } });
        if (changed.count !== 1) throw new ApiError(404, "NOT_ON_ROSTER", "선거인 명부에 없는 사람입니다.");
        detail.entryId = c.entryId;
        break;
      }
      case "REMOVE": {
        const removed = await tx.electorateEntry.deleteMany({ where: { id: c.entryId!, electionId, tokenIssuedAt: null } });
        if (removed.count !== 1) throw new ApiError(404, "NOT_ON_ROSTER", "선거인 명부에 없는 사람입니다.");
        detail.entryId = c.entryId;
        break;
      }
      case "RETAKE": {
        const { versionId, categoryFilter, members } = await this.rosterMembers(tx, e, c);
        // 이의신청 승인으로 들어온 사람은 한 명씩 심사를 거쳤으므로 남긴다
        await tx.electorateEntry.deleteMany({ where: { electionId, tokenIssuedAt: null, source: { not: "APPROVAL" } } });
        const kept = await tx.electorateEntry.count({ where: { electionId } });
        await tx.electorateEntry.createMany({
          data: members.map((m) => ({ electionId, studentId: m.studentId, name: m.name, email: m.email, category: m.category, source: m.source })),
          skipDuplicates: true,
        });
        patch.groupVersion = { connect: { id: versionId } };
        patch.categoryFilter = categoryFilter;
        Object.assign(detail, { groupVersionId: versionId, filtered: categoryFilter !== null, keptApproved: kept });
        break;
      }
      case "CLEAR":
        await tx.electorateEntry.deleteMany({ where: { electionId, tokenIssuedAt: null } });
        break;
    }

    // 지우는 동안 투표권이 나갔다면 그 행은 남아 있다: 전부 취소한다
    await this.assertNoTokens(tx, electionId);
    const rows = await tx.electorateEntry.findMany({ where: { electionId }, select: { studentId: true, name: true, email: true, category: true } });
    const frozen = e.status === "FROZEN";
    // 명부 해시는 확정할 때 처음 공개한다. 그 뒤 투표 시작 전에 명부를 고치면 고친 명부의 해시로 바꾸고, 앞뒤 값을 감사 로그에 남긴다.
    const rosterHash = frozen ? contentHash(rows) : null;
    // 확정할 때의 규칙(선거인이 적으면 실시간 투표율을 공개하지 않는다)을 명부를 고친 뒤에도 지킨다:
    // 고친 명부가 그 수에 못 미치면 투표율 갱신을 '마감 후에만'으로 바꾸고 감사 로그에 남긴다.
    const tooSmall = frozen && rows.length < SMALL_ELECTORATE && e.turnoutVisibility !== "NONE" && e.turnoutRefreshMin === 0;
    await tx.election.update({
      where: { id: electionId },
      data: { ...patch, rosterHash, electorateEmpty: frozen && rows.length === 0, electorateTakenAt: e.electorateTakenAt ?? now, ...(tooSmall ? { turnoutRefreshMin: -1 } : {}) },
    });
    await tx.turnoutSnapshot.updateMany({ where: { electionId }, data: { electorate: rows.length } });
    if (!frozen) await expireFreezeRequest(tx, this.audit, electionId);
    await log(`electorate.${c.op.toLowerCase()}`, {
      ...detail, before, after: rows.length,
      ...(frozen ? { previousRosterHash: e.rosterHash, rosterHash } : {}),
      ...(tooSmall ? { turnoutRefreshMin: -1, turnoutRefreshMinBefore: 0 } : {}),
    });
    return { electorate: rows.length, ...(frozen ? { rosterHash } : {}), ...(tooSmall ? { turnoutRefreshMin: -1 } : {}) };
  }

  // ── 보기 ──

  /** 선거인 명부. 선거를 고칠 수 있거나 명부를 볼 수 있는 사람에게만. */
  async list(user: RequestUser, electionId: string, query: { q?: string; offset?: string; limit?: string }) {
    const ref = { type: "ELECTION" as const, id: electionId };
    const perms = await this.rbac.permissionsOn(user.id, ref);
    if (!perms.has("election.edit") && !perms.has("electorate.view")) await this.rbac.require(user.id, "electorate.view", ref);
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const now = this.clock.now();
    const status = effectiveStatus(e, now);
    const q = text(query.q).slice(0, 100);
    const { offset, limit } = paging(query.offset, query.limit);
    // 명부 없는 선거에는 보여 줄 명부가 없다. 참여자는 참여 현황 권한으로만 따로 본다(GET /participants).
    const openMode = e.electorateMode === "OPEN";
    const where = openMode ? { electionId, id: "" } : { electionId, ...search(q) };
    const [electorate, issued, total, rows] = await Promise.all([
      openMode ? (e.electorateTotal ?? 0) : this.prisma.electorateEntry.count({ where: { electionId } }),
      this.prisma.electorateEntry.count({ where: { electionId, tokenIssuedAt: { not: null } } }),
      this.prisma.electorateEntry.count({ where }),
      this.prisma.electorateEntry.findMany({
        where, orderBy: { studentId: "asc" }, skip: offset, take: limit,
        select: { id: true, studentId: true, name: true, category: true, source: true, ineligibleAt: true },
      }),
    ]);
    const lockedReason = openMode ? "OPEN_ELECTORATE" : status !== "DRAFT" && status !== "FROZEN" ? "OPENED" : issued > 0 ? "TOKENS_ISSUED" : null;
    await this.audit.append({
      actorId: user.id, action: "electorate.view", resourceType: "ELECTION", resourceId: electionId,
      detail: { offset, limit, searched: q !== "", count: total },
    });
    return {
      status: status as string, snapshot: e.electorateTakenAt !== null, electorate, total, offset, limit,
      editable: lockedReason === null && perms.has("election.edit"), lockedReason,
      requiredApprovals: e.status === "DRAFT" ? 0 : approvalsBeyondProposer(e.approvalRules, "ROSTER_CHANGE_AFTER_FREEZE"),
      groupVersionId: e.groupVersionId, categoryFilter: e.categoryFilter, rosterHash: e.rosterHash,
      rows: rows.map((r) => ({ id: r.id, studentId: r.studentId, name: r.name, category: r.category, source: r.source, excluded: r.ineligibleAt !== null })),
    };
  }

  /**
   * 참여 현황을 볼 수 있는 상태인지, 승인이 필요한 선거라면 승인받은 열람이 있는지 확인한다.
   * 승인받은 열람은 요청한 사람이, 승인이 끝난 뒤 24시간 동안만 쓸 수 있다.
   */
  async participationAccess(user: RequestUser, electionId: string) {
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    const now = this.clock.now();
    const blocked = participationBlock(e, now);
    if (blocked) throw blocked;
    const need = approvalsBeyondProposer(e.approvalRules, "EXPORT_VOTER_LIST");
    let actionId: string | null = null;
    let until: Date | null = null;
    if (need > 0) {
      const granted = await this.prisma.pendingAction.findFirst({
        where: {
          electionId, kind: "EXPORT_VOTER_LIST", status: "EXECUTED", proposerId: user.id,
          executedAt: { gt: new Date(now.getTime() - PARTICIPATION_ACCESS_MS) },
        },
        orderBy: { executedAt: "desc" }, select: { id: true, executedAt: true },
      });
      if (!granted) {
        await this.audit.append({ actorId: user.id, action: "participation.view.denied", resourceType: "ELECTION", resourceId: electionId, detail: { reason: "APPROVAL_REQUIRED" } });
        throw forbidden(`다른 관리자 ${need}명의 승인을 받아야 볼 수 있습니다. 먼저 열람을 요청해 주세요.`, "APPROVAL_REQUIRED");
      }
      actionId = granted.id;
      until = new Date(granted.executedAt!.getTime() + PARTICIPATION_ACCESS_MS);
    }
    return { e, actionId, until };
  }

  private participationWhere(electionId: string, filter: ParticipationFilter, q: string): Prisma.ElectorateEntryWhereInput {
    return {
      electionId,
      ...(filter === "done" ? { tokenIssuedAt: { not: null } } : filter === "pending" ? { tokenIssuedAt: null } : {}),
      ...search(q),
    };
  }

  /** 참여 현황: 선거인마다 투표권을 받았는지(기명투표는 투표했는지). 시각은 싣지 않는다. 볼 때마다 감사 로그 한 줄. */
  async participation(user: RequestUser, electionId: string, query: { filter?: string; q?: string; offset?: string; limit?: string }) {
    const filter = filterOf(query.filter);
    const { e, actionId, until } = await this.participationAccess(user, electionId);
    const q = text(query.q).slice(0, 100);
    const { offset, limit } = paging(query.offset, query.limit);
    const where = this.participationWhere(electionId, filter, q);
    const [electorate, done, total, rows] = await Promise.all([
      this.prisma.electorateEntry.count({ where: { electionId } }),
      this.prisma.electorateEntry.count({ where: { electionId, tokenIssuedAt: { not: null } } }),
      this.prisma.electorateEntry.count({ where }),
      this.prisma.electorateEntry.findMany({
        where, orderBy: { studentId: "asc" }, skip: offset, take: limit,
        select: { studentId: true, name: true, category: true, tokenIssuedAt: true, ineligibleAt: true },
      }),
    ]);
    await this.audit.append({
      actorId: user.id, action: "participation.view", resourceType: "ELECTION", resourceId: electionId,
      detail: { filter, count: total, offset, limit, searched: q !== "", ...(actionId ? { actionId } : {}) },
    });
    return {
      basis: basisOf(e), counts: { electorate, done, pending: electorate - done }, filter, total, offset, limit, accessUntil: until,
      rows: rows.map(rowOf),
    };
  }

  /** 참여 현황 내보내기: 조건에 맞는 선거인 전부. 내보낼 때마다 감사 로그 한 줄. */
  async exportParticipation(user: RequestUser, electionId: string, body: { filter?: string }) {
    const filter = filterOf(body.filter);
    const { e, actionId } = await this.participationAccess(user, electionId);
    const rows = await this.prisma.electorateEntry.findMany({
      where: this.participationWhere(electionId, filter, ""), orderBy: { studentId: "asc" },
      select: { studentId: true, name: true, category: true, tokenIssuedAt: true, ineligibleAt: true },
    });
    await this.audit.append({
      actorId: user.id, action: "participation.export", resourceType: "ELECTION", resourceId: electionId,
      detail: { filter, count: rows.length, ...(actionId ? { actionId } : {}) },
    });
    return { basis: basisOf(e), filter, rows: rows.map(rowOf) };
  }
}

const filterOf = (raw: unknown): ParticipationFilter => {
  if (raw === undefined || raw === "") return "all";
  if (!(PARTICIPATION_FILTERS as readonly unknown[]).includes(raw)) throw badRequest("볼 대상을 all, pending, done 가운데에서 골라 주세요.", "VALIDATION_FAILED");
  return raw as ParticipationFilter;
};

/** 비밀투표에서 서버가 아는 것은 투표권 발급뿐이다. 기명투표는 표를 낸 사실을 안다. */
const basisOf = (e: Pick<Election, "ballotType">) => (e.ballotType === "OPEN" ? "BALLOT_CAST" : "TOKEN_ISSUED");

const rowOf = (r: { studentId: string; name: string; category: string | null; tokenIssuedAt: Date | null; ineligibleAt: Date | null }) => ({
  studentId: r.studentId, name: r.name, category: r.category, done: r.tokenIssuedAt !== null, excluded: r.ineligibleAt !== null,
});

/**
 * 참여 현황을 볼 수 없는 상태면 그 이유. 명단 추출을 꺼 두지 않은 선거에서, 투표가 끝난 뒤부터 본다.
 * 투표 중에는 rules.voterList.whileOpen 을 켠 선거에서만 본다: 투표 중에 "방금 누가 투표했는지"를 되풀이해 물으면
 * 공개 게시판에 방금 붙은 표와 그 사람을 짝지을 수 있고, 아직 투표하지 않은 사람의 이름도 실시간으로 나온다.
 * 명부 없는 선거는 참여자를 살펴 무효로 표시하는 것이 자격을 확인하는 유일한 길이라, 꺼 두는 설정(enabled)은 따르지 않는다.
 * 무효 표시는 마감 뒤에만 하므로 투표 중 열람은 명부 없는 선거에서도 whileOpen 을 따른다.
 * 연장해서 투표가 다시 열리면 다시 막힌다.
 */
export function participationBlock(e: Election, now: Date): ApiError | null {
  const status = effectiveStatus(e, now);
  if (status === "DRAFT") return conflict("ELECTION_NOT_FROZEN", "아직 선거인 명부가 확정되지 않았습니다.");
  if (e.electorateMode !== "OPEN" && (e.rules as Rules).voterList?.enabled === false) return conflict("VOTER_LIST_DISABLED", "투표자 명단 추출을 꺼 둔 선거입니다.");
  const whileOpen = (e.rules as Rules).voterList?.whileOpen === true;
  if (status === "FROZEN") return conflict("VOTER_LIST_NOT_YET", whileOpen ? "투표가 시작된 뒤부터 볼 수 있습니다." : "투표가 끝난 뒤부터 볼 수 있습니다.");
  if (status === "OPEN" && !whileOpen) return conflict("VOTER_LIST_AFTER_CLOSE", "투표가 끝난 뒤부터 볼 수 있습니다. 투표 중에도 보려면 확정 전에 '투표 중 명단 조회'를 켜야 합니다.");
  if (status === "CANCELLED") return conflict("ELECTION_CANCELLED", "취소된 선거입니다.");
  return null;
}
