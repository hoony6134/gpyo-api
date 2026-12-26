import { Injectable } from "@nestjs/common";
import type { ActionKind, Election } from "@prisma/client";
import { AuditService } from "../audit/audit.service.js";
import { BoxClient } from "../box/box-client.js";
import { ApiError, badRequest, conflict, unprocessable } from "../common/errors.js";
import type { Tx } from "../common/prisma.service.js";
import type { Permission } from "../rbac/permissions.js";
import { type ElectorateChange, ElectorateService, openElectorate, participationBlock } from "./electorate.service.js";
import { type MarkChange, ParticipantsService } from "./participants.service.js";
import { electionJsonOf, ElectionsService } from "./elections.service.js";
import { turnoutCounts } from "./open-electorate.js";
import { effectiveStatus, extensionRuleOf, pct, quorumOf, type Rules } from "./status.js";

/** 사유의 길이 한도 */
export const REASON_MAX = 500;

/** 다자 승인을 거칠 수 있는 행위 (수동 승인은 심사 쪽에서 따로 다룬다) */
export const LIFECYCLE_KINDS = [
  "EXTEND", "EARLY_CLOSE", "CANCEL", "CLOSE_UNOPENED", "INVALIDATE", "EXPORT_VOTER_LIST", "ROSTER_CHANGE_AFTER_FREEZE",
  "FREEZE", "FORCE_TALLY",
] as const satisfies readonly ActionKind[];
export type LifecycleKind = (typeof LIFECYCLE_KINDS)[number];

/** 행위를 발의하거나 승인하는 데 필요한 권한 */
export const KIND_PERMISSION: Record<LifecycleKind, Permission> = {
  EXTEND: "election.extend",
  EARLY_CLOSE: "election.close",
  CANCEL: "election.cancel",
  CLOSE_UNOPENED: "election.cancel",
  INVALIDATE: "election.cancel",
  EXPORT_VOTER_LIST: "electorate.participation",
  ROSTER_CHANGE_AFTER_FREEZE: "eligibility.review",
  FREEZE: "election.freeze",
  // 미달인 선거를 어떻게 끝낼지 정하는 일이라 미개표 종결과 같은 권한으로 한다. tally.run 은 정해진 대로 개표하는 권한이다.
  FORCE_TALLY: "election.cancel",
};

export type ActionPayload = { reason: string; closesAt?: string; studentId?: string } & Partial<ElectorateChange> & Partial<MarkChange>;

/**
 * 행위를 발의하거나 승인하는 데 필요한 권한. "확정 후 명부 변경" 가운데 선거인 제외는 심사 권한으로,
 * 명부 자체를 고치는 일(추가·수정·삭제·다시 가져오기·비우기)은 선거를 고치는 권한으로 한다.
 */
export const permissionFor = (kind: LifecycleKind, payload: unknown): Permission =>
  kind === "ROSTER_CHANGE_AFTER_FREEZE" && (payload as ActionPayload | null)?.op ? "election.edit" : KIND_PERMISSION[kind];
export type ExecCtx = { actorId: string; actionId: string | null; now: Date; approverIds: string[] };

const reasonOf = (raw: unknown, required: boolean): string => {
  const reason = typeof raw === "string" ? raw.trim() : "";
  if (reason.length > REASON_MAX) throw badRequest(`사유는 ${REASON_MAX}자까지 적을 수 있습니다.`, "VALIDATION_FAILED");
  if (required && !reason) throw badRequest("사유를 적어 주세요.", "VALIDATION_FAILED");
  return reason;
};

/** 분모와 참여 수. 명부 없는 선거는 무효로 표시한 참여자를 뺀 valid 로 개표 기준을 견준다 (명부 방식에서는 issued 와 같다). */
const counts = async (tx: Tx, e: Election) => {
  const c = await turnoutCounts(tx, e);
  return e.electorateMode === "OPEN" ? c : { electorate: c.electorate, issued: c.issued };
};
const votedOf = (c: { issued: number; valid?: number }) => c.valid ?? c.issued;

/**
 * 선거의 상태를 바꾸는 민감한 행위: 확정, 연장, 조기 종료, 취소, 미개표 종결, 강제 개표, 무효 처리, 투표자 명단 추출, 확정 후 명부 제외.
 * 행위마다 "지금 할 수 있는가"(check)와 "실행"(execute)을 따로 둔다. 다자 승인이 걸리면 발의할 때 check 만 하고,
 * 마지막 승인 때 check 를 다시 한 뒤 execute 한다. 둘 다 선거 행을 잠근 트랜잭션 안에서 부른다.
 */
@Injectable()
export class LifecycleService {
  constructor(
    private readonly audit: AuditService, private readonly box: BoxClient, private readonly electorate: ElectorateService,
    private readonly participants: ParticipantsService, private readonly elections: ElectionsService,
  ) {}

  /** 요청 본문에서 행위에 필요한 값만 추려 검증한다. 저장되는 payload 가 된다. */
  parse(kind: LifecycleKind, body: Record<string, unknown>): ActionPayload {
    switch (kind) {
      case "EXTEND": {
        const closesAt = typeof body.closesAt === "string" ? new Date(body.closesAt) : null;
        if (!closesAt || Number.isNaN(closesAt.getTime())) throw badRequest("새 종료 시각을 정해 주세요.", "VALIDATION_FAILED");
        return { reason: reasonOf(body.reason, true), closesAt: closesAt.toISOString() };
      }
      case "ROSTER_CHANGE_AFTER_FREEZE": {
        // 명부 없는 선거의 참여자 무효 표시와 되돌리기. 사유는 무효로 표시할 때만 꼭 받는다(check 에서 확인).
        if (body.mark !== undefined) return { reason: reasonOf(body.reason, false), ...this.participants.parse(body) };
        // 투표 시작 전 명부 수정. 사유는 확정한 선거에서만 꼭 받는다(check 에서 확인).
        if (body.op !== undefined) return { reason: reasonOf(body.reason, false), ...this.electorate.parse(body) };
        const studentId = typeof body.studentId === "string" ? body.studentId.trim() : "";
        if (!/^\d{4,12}$/.test(studentId)) throw badRequest("제외할 사람의 학번을 적어 주세요.", "VALIDATION_FAILED");
        return { reason: reasonOf(body.reason, true), studentId };
      }
      case "EARLY_CLOSE":
      case "FREEZE":
        return { reason: reasonOf(body.reason, false) };
      default:
        return { reason: reasonOf(body.reason, true) };
    }
  }

  /** 지금 이 행위를 할 수 있는지. 할 수 없으면 이유를 담은 오류를 던진다. */
  async check(tx: Tx, kind: LifecycleKind, e: Election, p: ActionPayload, now: Date): Promise<void> {
    const status = effectiveStatus(e, now);
    const rules = e.rules as Rules;
    switch (kind) {
      case "EXTEND": {
        if (status !== "OPEN" && status !== "CLOSED") throw conflict("ELECTION_NOT_OPEN", "투표 중이거나 마감한 뒤 개표 전인 선거만 연장할 수 있습니다.");
        // 강제 개표로 정한 뒤에는 복호화가 나왔을 수 있어 표를 더 받지 않는다
        if (e.tallyForcedAt) throw conflict("TALLY_FORCED", "강제 개표하기로 한 선거는 연장할 수 없습니다.");
        const rule = extensionRuleOf(rules);
        if (!rule) throw conflict("EXTENSION_NOT_ALLOWED", "연장을 허용하지 않은 선거입니다.");
        const c = await counts(tx, e);
        const q = quorumOf(rules, c.electorate, votedOf(c));
        if (q.quorumMet === null) throw conflict("EXTENSION_NEEDS_QUORUM", "개표 기준이 없는 선거는 연장할 수 없습니다.");
        if (q.quorumMet) throw conflict("QUORUM_MET", "개표 기준을 이미 충족한 선거는 연장할 수 없습니다.");
        const rounds = await tx.extension.findMany({ where: { electionId: e.id }, orderBy: { round: "asc" } });
        if (rounds.length >= rule.max) throw conflict("EXTENSION_LIMIT", `연장은 ${rule.max}번까지만 할 수 있습니다.`);
        const closesAt = new Date(p.closesAt!);
        const from = e.closesAt > now ? e.closesAt : now;
        if (!(closesAt > from)) throw badRequest("새 종료 시각은 지금의 종료 시각과 현재 시각보다 뒤여야 합니다.", "INVALID_EXTENSION");
        // 한 번에 늘릴 수 있는 시간: 설정값, 없으면 본 투표 기간(처음 정한 시작~종료)
        const firstClose = rounds[0]?.startsAt ?? e.closesAt;
        const limitMs = rule.maxMinutes !== null ? rule.maxMinutes * 60_000 : firstClose.getTime() - e.opensAt.getTime();
        if (closesAt.getTime() - from.getTime() > limitMs) {
          throw badRequest(`한 번에 ${Math.floor(limitMs / 60_000)}분까지만 연장할 수 있습니다.`, "EXTENSION_TOO_LONG");
        }
        return;
      }
      case "EARLY_CLOSE":
        if (status !== "OPEN") throw conflict("ELECTION_NOT_OPEN", "투표 중인 선거만 조기 종료할 수 있습니다.");
        if (rules.allowEarlyClose !== true) throw conflict("EARLY_CLOSE_NOT_ALLOWED", "조기 종료를 허용하지 않은 선거입니다.");
        return;
      case "CANCEL":
        if (status !== "DRAFT" && status !== "FROZEN" && status !== "OPEN") {
          throw conflict("ELECTION_NOT_CANCELLABLE", "투표가 끝나기 전의 선거만 취소할 수 있습니다. 끝난 선거는 미개표 종결이나 무효 처리로 정리해 주세요.");
        }
        return;
      case "CLOSE_UNOPENED":
        if (status !== "CLOSED") throw conflict("ELECTION_NOT_CLOSED", "투표가 끝났고 아직 개표하지 않은 선거만 미개표로 종결할 수 있습니다.");
        return;
      case "FREEZE":
        await this.elections.checkFreeze(tx, e, now);
        return;
      case "FORCE_TALLY": {
        if (status !== "CLOSED") throw conflict("ELECTION_NOT_CLOSED", "투표가 끝났고 아직 개표하지 않은 선거만 강제로 개표할 수 있습니다.");
        if (e.tallyForcedAt) throw conflict("TALLY_FORCED", "이미 강제 개표하기로 한 선거입니다.");
        const c = await counts(tx, e);
        const { quorumMet } = quorumOf(rules, c.electorate, votedOf(c));
        if (quorumMet !== false) throw conflict("QUORUM_MET", "개표 기준이 없거나 이미 충족한 선거는 강제 개표가 필요하지 않습니다. 그대로 개표해 주세요.");
        return;
      }
      case "INVALIDATE":
        if (status !== "TALLIED" && status !== "PUBLISHED") throw conflict("NOT_TALLIED", "개표한 선거만 무효로 처리할 수 있습니다.");
        return;
      case "EXPORT_VOTER_LIST": {
        const blocked = participationBlock(e, now);
        if (blocked) throw blocked;
        return;
      }
      case "ROSTER_CHANGE_AFTER_FREEZE": {
        if (p.mark) return this.participants.check(tx, e, p as MarkChange, p.reason, now);
        if (e.electorateMode === "OPEN") throw openElectorate();
        if (p.op) {
          if (e.status !== "DRAFT" && !p.reason) throw badRequest("사유를 적어 주세요.", "VALIDATION_FAILED");
          return this.electorate.check(tx, e, p as ElectorateChange, now);
        }
        if (status !== "FROZEN" && status !== "OPEN") throw conflict("ROSTER_CHANGE_CLOSED", "확정한 뒤부터 투표가 끝나기 전까지만 선거인을 제외할 수 있습니다.");
        const entry = await tx.electorateEntry.findUnique({ where: { electionId_studentId: { electionId: e.id, studentId: p.studentId! } } });
        if (!entry) throw new ApiError(404, "NOT_ON_ROSTER", "선거인 명부에 없는 학번입니다.");
        if (entry.ineligibleAt) throw conflict("ALREADY_EXCLUDED", "이미 제외한 선거인입니다.");
        return;
      }
    }
  }

  /** 실행. 상태를 바꾸고, 투표함에 알리고, 감사 로그를 남긴다. 돌려주는 값은 응답에 덧붙인다. */
  async execute(tx: Tx, kind: LifecycleKind, e: Election, p: ActionPayload, ctx: ExecCtx): Promise<Record<string, unknown>> {
    const { now } = ctx;
    const secret = e.ballotType === "SECRET";
    const by = { actionId: ctx.actionId, ...(ctx.approverIds.length ? { approverIds: ctx.approverIds } : {}) };
    const log = (action: string, detail: Record<string, unknown>) =>
      this.audit.append({ actorId: ctx.actorId, action, resourceType: "ELECTION", resourceId: e.id, detail: { ...detail, ...by } }, tx);

    // 선거가 끝나면 그 안에서 기다리던 일도 끝낸다: 승인을 기다리던 요청은 만료하고, 심사를 기다리던 이의신청은 닫는다(반려가 아니다).
    // 끝난 선거의 명부에 사람을 넣거나 기간을 늘릴 일은 없다.
    const endPending = async () => {
      const actions = await tx.pendingAction.updateMany({
        where: { electionId: e.id, status: "PENDING", ...(ctx.actionId ? { id: { not: ctx.actionId } } : {}) }, data: { status: "EXPIRED" },
      });
      const requests = await tx.eligibilityRequest.updateMany({ where: { electionId: e.id, status: "PENDING" }, data: { status: "CLOSED", decidedAt: now } });
      if (actions.count + requests.count > 0)
        await this.audit.append({
          actorId: null, action: "election.pending.close", resourceType: "ELECTION", resourceId: e.id,
          detail: { reason: "ELECTION_ENDED", actions: actions.count, requests: requests.count },
        }, tx);
    };

    switch (kind) {
      case "EXTEND": {
        const closesAt = new Date(p.closesAt!);
        const round = (await tx.extension.count({ where: { electionId: e.id } })) + 1;
        const turnout = await counts(tx, e);
        await tx.extension.create({
          data: { electionId: e.id, round, startsAt: e.closesAt, endsAt: closesAt, actionId: ctx.actionId, reason: p.reason, decidedById: ctx.actorId, createdAt: now },
        });
        // 마감한 뒤에 연장하면 표를 다시 받으므로, 적어 둔 마감 공고(기록 수와 체인 해시)는 지운다. 다시 끝난 뒤에 새로 적는다.
        await tx.election.update({ where: { id: e.id }, data: { closesAt, closingEntries: null, closingHead: null, closingRecordedAt: null, closingIssued: null } });
        // 투표함 호출을 감사 로그보다 먼저 둔다(확정과 같은 이유). 실패하면 전부 취소된다.
        if (secret) await this.box.registerElection(e.id, { election: electionJsonOf(e)!, opensAt: e.opensAt.toISOString(), closesAt: closesAt.toISOString() });
        // 연장 전 투표율을 함께 남긴다 (DESIGN 8.3 "연장 전후 투표율과 연장 이력은 공고에 포함")
        await log("election.extend", { round, previousClosesAt: e.closesAt.toISOString(), closesAt: closesAt.toISOString(), ...turnout });
        return { closesAt, round };
      }
      case "EARLY_CLOSE": {
        await tx.election.update({ where: { id: e.id }, data: { closesAt: now } });
        if (secret) await this.box.registerElection(e.id, { election: electionJsonOf(e)!, opensAt: e.opensAt.toISOString(), closesAt: now.toISOString() });
        await log("election.close", { previousClosesAt: e.closesAt.toISOString(), closesAt: now.toISOString() });
        return { closesAt: now };
      }
      case "CANCEL": {
        await tx.election.update({ where: { id: e.id }, data: { status: "CANCELLED", endedAt: now, endedReason: p.reason } });
        await endPending();
        // 확정한 비밀투표는 투표함에도 있다. 닫아서 표와 복호화를 더 받지 않게 한다. 표는 열지 않는다.
        if (secret && e.status !== "DRAFT") await this.box.seal(e.id);
        await log("election.cancel", { from: effectiveStatus(e, now) });
        return {};
      }
      case "CLOSE_UNOPENED": {
        const turnout = await counts(tx, e);
        const q = quorumOf(e.rules as Rules, turnout.electorate, votedOf(turnout));
        await tx.election.update({ where: { id: e.id }, data: { status: "CLOSED_UNOPENED", endedAt: now, endedReason: p.reason } });
        await endPending();
        if (secret) await this.box.seal(e.id);
        await log("election.close_unopened", { ...turnout, quorumPct: q.quorumPct, quorumMet: q.quorumMet });
        return {};
      }
      case "FREEZE":
        await this.elections.freezeLocked(tx, e, now, ctx.actorId, { ...(p.reason ? { reason: p.reason } : {}), ...by });
        return {};
      case "FORCE_TALLY": {
        const turnout = await counts(tx, e);
        const q = quorumOf(e.rules as Rules, turnout.electorate, votedOf(turnout));
        await tx.election.update({ where: { id: e.id }, data: { tallyForcedAt: now, tallyForcedReason: p.reason, tallyReleasedAt: e.tallyReleasedAt ?? now } });
        // 기준에 못 미친 선거를 두고 기다리던 연장과 미개표 종결 요청은 더 맞지 않는다. 나중에 승인되지 않게 만료시킨다.
        const stale = await tx.pendingAction.updateMany({
          where: { electionId: e.id, status: "PENDING", kind: { in: ["EXTEND", "CLOSE_UNOPENED"] } }, data: { status: "EXPIRED" },
        });
        // 투표함이 부분 복호화를 받기 시작한다. 이미 풀린 투표함에 다시 불러도 된다.
        if (secret) await this.box.releaseDecryptions(e.id);
        await log("election.tally.force", {
          ...turnout, quorumPct: q.quorumPct, turnoutPct: pct(votedOf(turnout), turnout.electorate), ...(stale.count ? { expiredActions: stale.count } : {}),
        });
        return {};
      }
      case "INVALIDATE": {
        await tx.election.update({ where: { id: e.id }, data: { status: "INVALIDATED", endedAt: now, endedReason: p.reason } });
        await endPending();
        await log("election.invalidate", { from: e.status });
        return {};
      }
      case "EXPORT_VOTER_LIST": {
        // 참여 현황 열람을 허락한 기록. 실제로 본 일과 내보낸 일은 그때마다 따로 남는다.
        const turnout = await counts(tx, e);
        await log("participation.access", turnout);
        return {};
      }
      case "ROSTER_CHANGE_AFTER_FREEZE": {
        if (p.mark) return this.participants.execute(tx, e, p as MarkChange, p.reason, ctx.actorId, now, log);
        if (p.op) return this.electorate.execute(tx, e, p as ElectorateChange, now, log);
        const entry = await tx.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: e.id, studentId: p.studentId! } } });
        await tx.electorateEntry.update({ where: { id: entry.id }, data: { ineligibleAt: now, ineligibleReason: p.reason } });
        // 학번은 감사 로그에 적지 않는다. 명부의 행 id 만 남긴다.
        await log("electorate.exclude", { entryId: entry.id, hadVoted: entry.tokenIssuedAt !== null });
        return { hadVoted: entry.tokenIssuedAt !== null };
      }
    }
  }

  /** 개표 기준을 충족하지 못한 선거는 표를 열지 않는다 */
  static quorumShortfall(): ApiError {
    return unprocessable("QUORUM_NOT_MET", "개표 기준을 충족하지 못해 개표할 수 없습니다. 연장하거나 미개표로 종결하거나, 이유를 남기고 강제로 개표해 주세요.");
  }
}
