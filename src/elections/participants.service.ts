import { Injectable } from "@nestjs/common";
import type { Election, Prisma } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, badRequest, conflict, forbidden, notFound, unauthorized } from "../common/errors.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";
import { RbacService } from "../rbac/rbac.service.js";
import { contentHash } from "../rosters/roster-parser.js";
import { ElectorateService } from "./electorate.service.js";
import { type InvalidImpact, invalidImpact, quorumNeeded, turnoutCounts } from "./open-electorate.js";
import { type ContestSpec, isAbstainOption } from "./outcome.js";
import { approvalsBeyondProposer, effectiveStatus, pct, quorumOf, type Rules } from "./status.js";

export const PARTICIPANT_FILTERS = ["all", "valid", "invalid"] as const;
export type ParticipantFilter = (typeof PARTICIPANT_FILTERS)[number];
/** 한 번에 표시를 바꿀 수 있는 참여자 수 */
export const MARK_MAX = 2000;
const REASON_MAX = 500;
const PAGE_MAX = 200;

/** PendingAction.payload 에 담기는 무효 표시 변경. 참여 기록의 id 만 담는다. */
export type MarkChange = {
  mark: "INVALID" | "VALID";
  entryIds: string[];
  /** 명단과 대조해서 고른 것이면 그 명단 버전 */
  groupVersionId?: string;
};

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const notOpenMode = () => conflict("NOT_OPEN_ELECTORATE", "선거인 명부로 치르는 선거입니다. 참여자 무효 표시는 로그인한 모든 사용자가 참여하는 선거에서만 씁니다.");

type StoredOutcome = {
  turnoutPct?: number;
  quorum?: { quorumPct: number | null; quorumMet: boolean | null };
  contests?: { title: string; margin: number; ranked?: unknown }[];
};

/**
 * 명부 없는 선거(로그인한 모든 사용자)의 참여자.
 *
 * 참여 기록(ElectorateEntry, 출처 LOGIN)은 투표권을 줄 때 생긴다. 마감한 뒤 선거관리 기구가 참여자를 살펴
 * 자격이 없는 사람을 무효로 표시할 수 있다. 표시는 유효 참여 수(투표율, 개표 기준)에서만 빼고 **표는 빼지 않는다**:
 * 비밀투표에서는 사람과 표가 이어지지 않아 그 사람의 표를 찾을 수 없고, 찾을 수 있게 만들면 비밀이 깨진다 (DESIGN 8.6).
 * 대신 무효 표시한 사람들의 표가 결과에 가장 불리하게 들어 있었다고 가정해도 결과가 같은지를 계산해 함께 알린다.
 */
@Injectable()
export class ParticipantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
    private readonly rbac: RbacService,
    private readonly electorate: ElectorateService,
  ) {}

  // ── 무효 표시 (다자 승인의 "확정 후 명부 변경"으로 실행된다) ──

  /** 요청 본문에서 변경 내용을 추려 검증한다. */
  parse(body: Record<string, unknown>): MarkChange {
    if (body.mark !== "INVALID" && body.mark !== "VALID") throw badRequest("무효로 표시할지 되돌릴지 정해 주세요.", "VALIDATION_FAILED");
    const ids = Array.isArray(body.entryIds) ? [...new Set(body.entryIds.filter((x): x is string => typeof x === "string" && x.length > 0 && x.length <= 64))] : [];
    if (ids.length === 0) throw badRequest("참여자를 한 명 이상 골라 주세요.", "VALIDATION_FAILED");
    if (ids.length > MARK_MAX) throw badRequest(`한 번에 ${MARK_MAX}명까지 처리할 수 있습니다.`, "VALIDATION_FAILED");
    const groupVersionId = text(body.groupVersionId);
    return { mark: body.mark, entryIds: ids, ...(groupVersionId ? { groupVersionId } : {}) };
  }

  /** 지금 표시를 바꿀 수 없는 이유. 바꿀 수 있으면 null. 마감한 뒤부터 결과를 공표하기 전까지만 된다. */
  private markBlock(e: Election, now: Date): ApiError | null {
    if (e.electorateMode !== "OPEN") return notOpenMode();
    const status = effectiveStatus(e, now);
    if (status === "CLOSED" || status === "TALLIED") return null;
    if (status === "PUBLISHED") return conflict("ALREADY_PUBLISHED", "결과를 공표한 뒤에는 무효 표시를 바꿀 수 없습니다.");
    if (status === "DRAFT" || status === "FROZEN" || status === "OPEN") return conflict("ELECTION_NOT_CLOSED", "투표가 끝난 뒤에 처리할 수 있습니다.");
    return conflict("ELECTION_ENDED", "종결한 선거의 참여자는 바꿀 수 없습니다.");
  }

  async check(tx: Tx, e: Election, c: MarkChange, reason: string, now: Date): Promise<void> {
    const blocked = this.markBlock(e, now);
    if (blocked) throw blocked;
    if (c.mark === "INVALID" && !reason) throw badRequest("무효로 처리하는 사유를 적어 주세요.", "VALIDATION_FAILED");
    if (reason.length > REASON_MAX) throw badRequest(`사유는 ${REASON_MAX}자까지 적을 수 있습니다.`, "VALIDATION_FAILED");
    const found = await tx.electorateEntry.count({ where: { electionId: e.id, id: { in: c.entryIds }, tokenIssuedAt: { not: null } } });
    if (found !== c.entryIds.length) throw new ApiError(404, "NOT_A_PARTICIPANT", "이 선거의 참여자가 아닌 사람이 들어 있습니다.");
  }

  /**
   * 실행. 표시를 바꾸고 투표율 스냅숏과 (개표했다면) 저장된 투표율·개표 기준 충족 여부를 같은 트랜잭션에서 맞춘다.
   * 득표는 건드리지 않는다. 감사 로그에는 참여 기록의 id 와 수만 남긴다.
   */
  async execute(
    tx: Tx, e: Election, c: MarkChange, reason: string, actorId: string, now: Date,
    log: (action: string, detail: Record<string, unknown>) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const before = await turnoutCounts(tx, e);
    const where = { electionId: e.id, id: { in: c.entryIds }, tokenIssuedAt: { not: null } };
    const changed = c.mark === "INVALID"
      ? await tx.electorateEntry.updateMany({ where: { ...where, invalidAt: null }, data: { invalidAt: now, invalidReason: reason, invalidById: actorId } })
      : await tx.electorateEntry.updateMany({ where: { ...where, invalidAt: { not: null } }, data: { invalidAt: null, invalidReason: null, invalidById: null } });
    const after = await turnoutCounts(tx, e);
    const quorum = quorumOf(e.rules as Rules, after.electorate, after.valid);
    await tx.turnoutSnapshot.updateMany({ where: { electionId: e.id }, data: { invalid: after.invalid } });
    // 이미 개표했다면 결과에 적힌 투표율과 개표 기준 충족 여부를 유효 참여 수에 맞춘다. 득표와 판정은 그대로다.
    const result = await tx.tallyResult.findUnique({ where: { electionId: e.id }, select: { outcome: true } });
    if (result) {
      const outcome = { ...(result.outcome as StoredOutcome), turnoutPct: pct(after.valid, after.electorate), quorum };
      await tx.tallyResult.update({ where: { electionId: e.id }, data: { outcome: outcome as Prisma.InputJsonObject } });
    }
    await log(c.mark === "INVALID" ? "participants.mark_invalid" : "participants.mark_valid", {
      entryIds: c.entryIds, requested: c.entryIds.length, changed: changed.count,
      invalidBefore: before.invalid, invalid: after.invalid, valid: after.valid, quorumMet: quorum.quorumMet,
      ...(c.groupVersionId ? { comparedWith: c.groupVersionId } : {}),
    });
    return { changed: changed.count, participants: after.issued, invalid: after.invalid, valid: after.valid };
  }

  // ── 보기 ──

  /** 참여자 목록. 참여 현황과 같은 권한·승인 규칙을 따르고, 볼 때마다 감사 로그 한 줄이 남는다. 무엇을 골랐는지는 여기에 없다. */
  async list(user: RequestUser, electionId: string, query: { filter?: string; q?: string; offset?: string; limit?: string }) {
    const filter = (query.filter || "all") as ParticipantFilter;
    if (!PARTICIPANT_FILTERS.includes(filter)) throw badRequest("볼 대상을 all, valid, invalid 가운데에서 골라 주세요.", "VALIDATION_FAILED");
    const { e, actionId, until } = await this.electorate.participationAccess(user, electionId);
    if (e.electorateMode !== "OPEN") throw notOpenMode();
    const now = this.clock.now();
    const q = text(query.q).slice(0, 100);
    const offset = Math.max(Math.floor(Number(query.offset)) || 0, 0);
    const limit = Math.min(Math.max(Math.floor(Number(query.limit)) || 50, 1), PAGE_MAX);
    const where: Prisma.ElectorateEntryWhereInput = {
      electionId, tokenIssuedAt: { not: null },
      ...(filter === "invalid" ? { invalidAt: { not: null } } : filter === "valid" ? { invalidAt: null } : {}),
      ...(q ? { OR: [{ studentId: { contains: q } }, { name: { contains: q, mode: "insensitive" } }] } : {}),
    };
    const [counts, total, rows, canMark] = await Promise.all([
      turnoutCounts(this.prisma, e),
      this.prisma.electorateEntry.count({ where }),
      this.prisma.electorateEntry.findMany({
        where, orderBy: { studentId: "asc" }, skip: offset, take: limit,
        select: { id: true, studentId: true, name: true, invalidAt: true, invalidReason: true },
      }),
      this.rbac.can(user.id, "eligibility.review", { type: "ELECTION", id: electionId }),
    ]);
    await this.audit.append({
      actorId: user.id, action: "participants.view", resourceType: "ELECTION", resourceId: electionId,
      detail: { filter, count: total, offset, limit, searched: q !== "", ...(actionId ? { actionId } : {}) },
    });
    const blocked = this.markBlock(e, now);
    return {
      status: effectiveStatus(e, now) as string, basis: e.ballotType === "OPEN" ? "BALLOT_CAST" : "TOKEN_ISSUED",
      counts: { total: counts.electorate, participants: counts.issued, invalid: counts.invalid, valid: counts.valid },
      filter, total, offset, limit, accessUntil: until,
      canMark: canMark && blocked === null, markBlockedBy: blocked?.code ?? (canMark ? null : "FORBIDDEN"),
      requiredApprovals: approvalsBeyondProposer(e.approvalRules, "ROSTER_CHANGE_AFTER_FREEZE"),
      rows: rows.map((r) => ({ id: r.id, studentId: r.studentId, name: r.name, invalid: r.invalidAt !== null, invalidReason: r.invalidReason, invalidAt: r.invalidAt })),
    };
  }

  /**
   * 명단과 대조: 그 명단에 없는 참여자를 무효 후보로 돌려준다. 아무것도 바꾸지 않는다. 표시는 관리자가 확인한 뒤 따로 요청한다.
   * 대조는 학번으로만 한다(명부와 같은 규칙).
   */
  async compare(user: RequestUser, electionId: string, body: { groupVersionId?: string; categoryFilter?: string | null }) {
    const { e, actionId } = await this.electorate.participationAccess(user, electionId);
    if (e.electorateMode !== "OPEN") throw notOpenMode();
    const version = await this.prisma.groupVersion.findUnique({ where: { id: text(body.groupVersionId) }, include: { group: true } });
    if (!version || version.group.orgId !== e.orgId) throw notFound("명단 버전을 찾을 수 없습니다.");
    await this.rbac.require(user.id, "group.use", { type: "GROUP", id: version.groupId });
    const category = text(body.categoryFilter) || null;
    const [members, participants] = await Promise.all([
      this.prisma.groupMember.findMany({ where: { versionId: version.id, ...(category ? { category } : {}) }, select: { studentId: true } }),
      this.prisma.electorateEntry.findMany({
        where: { electionId, tokenIssuedAt: { not: null } }, orderBy: { studentId: "asc" },
        select: { id: true, studentId: true, name: true, invalidAt: true },
      }),
    ]);
    const onRoster = new Set(members.map((m) => m.studentId));
    const missing = participants.filter((p) => !onRoster.has(p.studentId));
    await this.audit.append({
      actorId: user.id, action: "participants.compare", resourceType: "ELECTION", resourceId: electionId,
      detail: { groupVersionId: version.id, filtered: category !== null, rosterMembers: members.length, participants: participants.length, missing: missing.length, ...(actionId ? { actionId } : {}) },
    });
    return {
      groupVersionId: version.id, rosterLabel: `${version.group.name} v${version.version}`, categoryFilter: category, rosterMembers: members.length,
      participants: participants.length, matched: participants.length - missing.length, missing: missing.length,
      alreadyInvalid: missing.filter((p) => p.invalidAt !== null).length,
      truncated: missing.length > MARK_MAX,
      rows: missing.slice(0, MARK_MAX).map((p) => ({ id: p.id, studentId: p.studentId, name: p.name, invalid: p.invalidAt !== null })),
    };
  }

  /** 마감 뒤 굳힌 참여자 목록의 해시. 개표했거나 종결한 선거에서 처음 읽을 때 한 번 계산해 둔다. 그 전에는 null. */
  private async participantsHash(e: Election): Promise<string | null> {
    if (e.participantsHash) return e.participantsHash;
    if (e.status !== "TALLIED" && e.status !== "PUBLISHED" && e.status !== "CLOSED_UNOPENED") return null;
    const rows = await this.prisma.electorateEntry.findMany({
      where: { electionId: e.id, tokenIssuedAt: { not: null } }, select: { studentId: true, name: true, email: true, category: true },
    });
    const hash = contentHash(rows);
    await this.prisma.election.updateMany({ where: { id: e.id, participantsHash: null }, data: { participantsHash: hash } });
    return hash;
  }

  /**
   * 공개하는 숫자: 참여, 무효 처리, 유효 참여, 전체 학생 수, 투표율, 개표 기준. 이름은 없다.
   * 결과를 공표했거나 미개표로 종결한 뒤에는 로그인 없이 본다. 그 전에는 진행 현황을 볼 수 있는 사람만 본다.
   * 문항별 영향(contests)은 개표한 뒤에만 있고, 공표 전에는 개표 권한이 있는 사람에게만 준다.
   */
  async summary(user: RequestUser | undefined, electionId: string) {
    const e = await this.prisma.election.findUnique({ where: { id: electionId } });
    if (!e || e.status === "DRAFT" || e.electorateMode !== "OPEN") throw notFound("참여 현황이 없습니다.");
    const published = e.status === "PUBLISHED" || e.status === "CLOSED_UNOPENED";
    let perms = new Set<string>();
    if (!published) {
      if (!user) throw unauthorized();
      perms = await this.rbac.permissionsOn(user.id, { type: "ELECTION", id: electionId });
      if (!perms.has("turnout.view_aggregate")) throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    const rules = e.rules as Rules;
    const [c, result, hash] = await Promise.all([
      turnoutCounts(this.prisma, e),
      e.status === "PUBLISHED" || (e.status === "TALLIED" && perms.has("tally.run"))
        ? this.prisma.tallyResult.findUnique({ where: { electionId }, select: { counts: true, outcome: true } })
        : null,
      this.participantsHash(e),
    ]);
    const quorum = quorumOf(rules, c.electorate, c.valid);
    let contests: (InvalidImpact & { title: string })[] | null = null;
    if (result) {
      const specs = await this.specs(electionId, rules);
      const counts = result.counts as number[][];
      const stored = (result.outcome as StoredOutcome).contests ?? [];
      contests = specs.map((s, k) => ({
        title: s.title,
        ...invalidImpact(s, counts[k] ?? [], c.electorate, stored[k]?.margin ?? 0, c.invalid, s.type === "RANKED"),
      }));
    }
    return {
      electorateMode: "OPEN" as const, status: effectiveStatus(e, this.clock.now()) as string, ballotType: e.ballotType,
      total: c.electorate, note: e.electorateNote, participants: c.issued, invalid: c.invalid, valid: c.valid,
      pct: pct(c.valid, c.electorate), quorumPct: quorum.quorumPct, quorumMet: quorum.quorumMet, quorumNeeded: quorumNeeded(rules, c.electorate),
      rosterHash: e.rosterHash, participantsHash: hash,
      contests, atRisk: contests ? contests.some((x) => x.atRisk) : null,
    };
  }

  private async specs(id: string, rules: Rules): Promise<ContestSpec[]> {
    const contests = await this.prisma.contest.findMany({ where: { electionId: id }, orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } });
    return contests.map((c) => ({
      title: c.title, type: c.type, winRule: c.winRule,
      options: c.options.map((o) => ({ label: o.label, abstain: isAbstainOption(o, rules) })),
    }));
  }
}
