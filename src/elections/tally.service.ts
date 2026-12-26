import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { type BoardJson, decryptionsRequired, genesisOf, keyMode } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { BoxClient } from "../box/box-client.js";
import { canonicalJson, sha256Hex } from "../common/canonical.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from "../common/errors.js";
import { PrismaService, type Tx } from "../common/prisma.service.js";
import { RbacService } from "../rbac/rbac.service.js";
import { type CheckResult, type CheckState, resumeBoardCheck } from "./board-check.js";
import type { OpenBallotList, ReleaseResponse, ResultResponse, TallyResponse } from "./dto.js";
import { electionJsonOf, ElectionsService, extensionDto, forcedTallyOf } from "./elections.service.js";
import { LifecycleService } from "./lifecycle.service.js";
import { materialsOf } from "./materials.js";
import { turnoutCountsById } from "./open-electorate.js";
import { type ContestSpec, decideContest, type Decision, isAbstainOption, rankedDecision } from "./outcome.js";
import { isRanked, rankedContestOutcome, type RankedContestOutcome } from "./ranked.js";
import { effectiveStatus, errorAllowance, pct, quorumOf, type Rules } from "./status.js";

export type ContestOutcome = { title: string; total: number; leading: number[]; tie: boolean; margin: number };
export type Outcome = {
  turnoutPct: number;
  quorum: { quorumPct: number | null; quorumMet: boolean | null };
  /** 순위 선택 문항은 조합별 표 수로 계산한 탈락·이양 결과(ranked)가 함께 들어 있다 */
  contests: (ContestOutcome | RankedContestOutcome)[];
  /** 문항별 당선·가결 판정 (outcome.ts). 순위 선택 문항은 탈락·이양 결과를 한 줄로 줄인 것이다 */
  decisions: Decision[];
};

/** 오차(빠진 표 + 재발급 + 무자격)만큼의 표가 가장 불리하게 움직였다고 가정해도 결과가 유지되는가 (DESIGN 8.4) */
const robust = (contests: Outcome["contests"], error: number) => error <= 0 || contests.every((c) => c.margin > error);

/** 문항의 판정. 순위 선택은 탈락·이양 결과에서, 나머지는 득표와 당선·가결 기준에서 낸다. */
const decisionOf = (c: Outcome["contests"][number], spec: ContestSpec, counts: number[], electorate: number): Decision =>
  "ranked" in c ? rankedDecision(c.ranked, c.total) : decideContest(spec, counts, electorate);

/** 문항별 최다 득표 선택지. 당선·가결 판정은 decisions 에 따로 둔다(outcome.ts). */
export function outcomeOf(titles: string[], counts: number[][]): ContestOutcome[] {
  return counts.map((row, k) => {
    const sorted = [...row].sort((a, b) => b - a);
    const top = sorted[0] ?? 0;
    const leading = row.flatMap((c, i) => (c === top ? [i] : []));
    return { title: titles[k] ?? "", total: row.reduce((a, b) => a + b, 0), leading, tie: leading.length > 1, margin: top - (sorted[1] ?? 0) };
  });
}

@Injectable()
export class TallyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly config: AppConfig,
    private readonly audit: AuditService,
    private readonly box: BoxClient,
    private readonly elections: ElectionsService,
    private readonly rbac: RbacService,
  ) {}

  private async specs(tx: Tx | PrismaService, id: string, rules: Rules): Promise<ContestSpec[]> {
    const contests = await tx.contest.findMany({ where: { electionId: id }, orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } });
    return contests.map((c) => ({
      title: c.title, type: c.type, winRule: c.winRule,
      options: c.options.map((o) => ({ label: o.label, abstain: isAbstainOption(o, rules) })),
    }));
  }

  /** 분모와 참여 수. 명부 없는 선거는 분모가 전체 학생 수이고, 개표 기준은 무효로 표시한 참여자를 뺀 valid 로 견준다. */
  private turnoutOf(tx: Tx | PrismaService, id: string) {
    return turnoutCountsById(tx, id);
  }

  /**
   * 개표 기준 확인. 투표가 끝났고 투표율이 기준을 넘었으면 투표함에 복호화 제출을 받아도 된다고 알린다.
   * 기준에 못 미치면 422 QUORUM_NOT_MET: 투표함은 계속 닫혀 있고 표는 열리지 않는다 (DESIGN 8.3).
   * 강제 개표(LifecycleService 의 FORCE_TALLY)로 정한 선거는 그때 이미 풀렸으므로 released: true 다.
   * 사람의 재량이 아니라 규칙대로의 판정이라 다자 승인을 거치지 않는다. 개표 권한(tally.run)이 있는 사람이나 이 선거의 개표 위원이 부른다.
   * 여러 번 불러도 된다. 개표 기준이 없는 선거와 기명투표는 풀 것이 없어 그대로 released: true 를 돌려준다.
   */
  async release(user: RequestUser, id: string): Promise<ReleaseResponse> {
    const [perms, trustee] = await Promise.all([
      this.rbac.permissionsOn(user.id, { type: "ELECTION", id }),
      this.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: id, userId: user.id } }, select: { id: true } }),
    ]);
    if (!perms.has("tally.run") && !trustee) {
      await this.audit.append({ actorId: user.id, action: "tally.run.denied", resourceType: "ELECTION", resourceId: id });
      throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      const now = this.clock.now();
      const status = effectiveStatus(e, now);
      if (status === "TALLIED" || status === "PUBLISHED") return { id, status, released: true };
      if (status !== "CLOSED") throw conflict("ELECTION_NOT_CLOSED", "투표가 끝난 뒤에만 개표할 수 있습니다.");
      const t = await this.turnoutOf(tx, id);
      const q = quorumOf(e.rules as Rules, t.electorate, t.valid);
      if (q.quorumMet === false && !e.tallyForcedAt) throw LifecycleService.quorumShortfall();
      if (e.ballotType !== "SECRET" || q.quorumMet === null || e.tallyReleasedAt) return { id, status, released: true };
      await tx.election.update({ where: { id }, data: { tallyReleasedAt: now } });
      await this.box.releaseDecryptions(id);
      await this.audit.append({
        actorId: user.id, action: "election.tally.release", resourceType: "ELECTION", resourceId: id,
        detail: { electorate: t.electorate, issued: t.issued, ...(t.invalid > 0 ? { invalid: t.invalid, valid: t.valid } : {}), quorumPct: q.quorumPct, turnoutPct: pct(t.valid, t.electorate) },
      }, tx);
      return { id, status, released: true };
    }, { timeout: 60_000, maxWait: 15_000 });
  }

  /** 기명투표의 집계. 표가 평문이라 제외되지 않은 선거인의 선택을 그대로 센다. */
  private async tallyOpen(user: RequestUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      if (e.status !== "FROZEN") throw conflict("ALREADY_TALLIED", "이미 개표한 선거입니다.");
      const rules = e.rules as Rules;
      const { electorate, issued, valid } = await this.turnoutOf(tx, id);
      const quorum = quorumOf(rules, electorate, valid);
      if (quorum.quorumMet === false && !e.tallyForcedAt) throw LifecycleService.quorumShortfall();
      const specs = await this.specs(tx, id, rules);
      const [rows, excludedRows] = await Promise.all([
        tx.openBallot.findMany({ where: { electionId: id }, orderBy: { userId: "asc" } }),
        tx.electorateEntry.findMany({ where: { electionId: id, ineligibleAt: { not: null }, userId: { not: null } }, select: { userId: true } }),
      ]);
      // 확정 뒤 제외된 선거인의 표는 빼고 센다 (DESIGN 8.6: 기명투표는 해당 표를 제외하고 재집계)
      const excluded = new Set(excludedRows.map((x) => x.userId));
      const counted = rows.filter((r) => !excluded.has(r.userId));
      const counts = specs.map((c) => c.options.map(() => 0));
      for (const r of counted) {
        const choices = r.choices as number[];
        specs.forEach((_, k) => {
          const i = choices[k];
          if (Number.isInteger(i) && i >= 0 && i < counts[k].length) counts[k][i] += 1;
        });
      }
      const ineligible = rows.length - counted.length;
      // 게시판이 없으므로 집계에 쓴 표 전체의 해시를 남긴다. 같은 표 목록이면 같은 값이 나온다.
      const boardHeadHash = sha256Hex(canonicalJson({ electionId: id, ballots: counted.map((r) => ({ userId: r.userId, choices: r.choices })) }));
      const contests = outcomeOf(specs.map((c) => c.title), counts);
      const outcome: Outcome = { turnoutPct: pct(valid, electorate), quorum, contests, decisions: specs.map((c, k) => decideContest(c, counts[k], electorate)) };
      await tx.tallyResult.create({
        data: {
          electionId: id, electorateCount: electorate, issuedCount: issued, ballotCount: counted.length, ineligibleCount: ineligible,
          errorRatePct: 0, robustToError: true, counts, outcome, boardHeadHash,
        },
      });
      await tx.election.update({ where: { id }, data: { status: "TALLIED" } });
      await this.audit.append({
        actorId: user.id, action: "election.tally", resourceType: "ELECTION", resourceId: id,
        detail: { ballotType: "OPEN", boardHeadHash, ballots: counted.length, excludedBallots: ineligible, issued, electorate, counts },
      }, tx);
      return { id, status: "TALLIED" };
    });
  }

  /**
   * 개표 결과 저장. 투표함의 게시판을 받아
   *  1) 게시판의 선거 정보(발급 키·위원 키·문항)가 확정할 때 등록한 것과 같은지 대조하고,
   *  2) 서명·증명·체인·복호화 증명·득표를 모두 다시 확인한 뒤 (gpyo-crypto 의 verifyBoard 와 같은 확인)
   * 결과를 저장한다. 이 서비스는 표를 열 수 없다: 득표는 위원들의 부분 복호화로만 나온다.
   *
   * 표의 증명을 모두 확인하는 데는 표 수 × 칸 수에 비례하는 시간이 든다(칸 하나에 몇 ms).
   * 한 요청에 쓸 수 있는 시간(TALLY_BUDGET_MS)을 넘으면 어디까지 확인했는지 저장하고 `verifying` 을 돌려준다.
   * 같은 요청을 다시 보내면 거기서부터 이어서 한다.
   */
  async tally(user: RequestUser, id: string): Promise<TallyResponse> {
    const before = await this.prisma.election.findUnique({ where: { id } });
    if (!before) throw notFound("선거를 찾을 수 없습니다.");
    if (before.status === "TALLIED" || before.status === "PUBLISHED") throw conflict("ALREADY_TALLIED", "이미 개표한 선거입니다.");
    if (effectiveStatus(before, this.clock.now()) !== "CLOSED") throw conflict("ELECTION_NOT_CLOSED", "투표가 끝난 뒤에만 개표할 수 있습니다.");
    if (before.ballotType === "OPEN") return this.tallyOpen(user, id);
    // 개표 기준에 못 미친 선거는 게시판을 읽기도 전에 거절한다. 트랜잭션 안에서 한 번 더 확인한다.
    const early = await this.turnoutOf(this.prisma, id);
    if (quorumOf(before.rules as Rules, early.electorate, early.valid).quorumMet === false && !before.tallyForcedAt) throw LifecycleService.quorumShortfall();
    const expected = electionJsonOf(before)!;

    const fail = async (status: number, code: string, message: string, detail?: string): Promise<never> => {
      await this.audit.append({ actorId: user.id, action: "election.tally.failed", resourceType: "ELECTION", resourceId: id, detail: { code, ...(detail ? { detail } : {}) } });
      throw new ApiError(status, code, message);
    };
    // 마감 공고를 적지 못한 선거(게시판에서 표가 빠졌거나 다시 쓰였다고 볼 때)는 개표하지 않는다
    const blocked = await this.elections.closingBlock(before);
    if (blocked) {
      return fail(422, blocked.code, blocked.code === "BOARD_SHORT"
        ? `게시판의 기록(${blocked.entries}건)이 발급한 투표권(${blocked.issued}건)보다 오차 한도(${blocked.allowed}건)를 넘게 모자랍니다. 결과를 저장하지 않았습니다.`
        : "게시판이 투표 중에 확인한 기록과 이어지지 않습니다. 결과를 저장하지 않았습니다.");
    }

    const board: BoardJson = await this.box.getBoard(id);
    if (board?.format !== "gpyo-board/v1" || !Array.isArray(board.entries)) return fail(502, "BOARD_INVALID", "투표함의 게시판 형식이 올바르지 않습니다.");
    if (canonicalJson(board.election) !== canonicalJson(expected)) {
      return fail(502, "BOARD_MISMATCH", "게시판의 선거 정보가 확정할 때 등록한 것과 다릅니다.");
    }
    const threshold = keyMode(expected).mode === "threshold";
    if (!board.tally) {
      throw conflict("TALLY_NOT_READY", threshold
        ? `개표 위원 ${decryptionsRequired(expected)}명의 부분 복호화가 아직 모이지 않았습니다.`
        : "개표 위원 전원의 부분 복호화가 아직 모이지 않았습니다.");
    }
    const boardHeadHash = board.entries.length ? board.entries[board.entries.length - 1].chainHash : genesisOf(expected);
    // 게시판은 덧붙이기만 한다: 투표 중과 마감 때 이 서비스가 본 (기록 수, 체인 해시)를 이 게시판이 그대로 지나가야 한다
    const seen = await this.prisma.boardObservation.findMany({ where: { electionId: id } });
    const at = (n: number) => (n === 0 ? genesisOf(expected) : board.entries[n - 1]?.chainHash);
    if (seen.some((o) => at(o.entries) !== o.head)) {
      return fail(502, "BOARD_REWRITTEN", "게시판이 투표 중에 확인한 기록과 이어지지 않습니다. 결과를 저장하지 않았습니다.");
    }

    // 앞선 요청이 같은 게시판을 검증하다 멈췄으면 거기서 이어서 한다.
    const saved = await this.prisma.tallyProgress.findUnique({ where: { electionId: id } });
    const resume: CheckState | null = saved && saved.entries === board.entries.length && saved.headHash === boardHeadHash
      ? { verified: saved.verified, digest: saved.digest, aggregate: saved.aggregate as unknown as string[][][] }
      : null;
    const deadline = performance.now() + this.config.tallyBudgetMs;
    let check: CheckResult;
    try {
      check = resumeBoardCheck(board, resume, () => performance.now() >= deadline);
    } catch (err) {
      await this.prisma.tallyProgress.deleteMany({ where: { electionId: id } });
      return fail(422, "BOARD_INVALID", "게시판 검증에 실패했습니다. 결과를 저장하지 않았습니다.", err instanceof Error ? err.message : undefined);
    }
    if (!check.done) {
      const data = {
        entries: board.entries.length, headHash: boardHeadHash, verified: check.state.verified, digest: check.state.digest,
        aggregate: check.state.aggregate as Prisma.InputJsonValue,
      };
      await this.prisma.tallyProgress.upsert({ where: { electionId: id }, create: { electionId: id, ...data }, update: data });
      return { id, status: "CLOSED", verifying: { verified: check.state.verified, total: check.total } };
    }
    const { counts, counted: ballots } = check;
    // 검증을 통과한 게시판이 마감 공고에 적은 게시판과 같아야 한다: 위원들은 그 공고와 견준 게시판의 합계를 복호화했다.
    const closing = await this.elections.closingOf(before);
    if (closing && (closing.entries !== board.entries.length || closing.head !== boardHeadHash)) {
      return fail(502, "BOARD_MISMATCH", "게시판이 마감 공고에 적은 기록 수나 체인 해시와 다릅니다.");
    }

    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      if (e.status !== "FROZEN") throw conflict("ALREADY_TALLIED", "이미 개표한 선거입니다.");
      const [{ electorate, issued, valid }, ineligible, reissued] = await Promise.all([
        this.turnoutOf(tx, id),
        tx.electorateEntry.count({ where: { electionId: id, tokenIssuedAt: { not: null }, ineligibleAt: { not: null } } }),
        tx.electorateEntry.aggregate({ where: { electionId: id }, _sum: { reissueCount: true } }),
      ]);
      const rules = e.rules as Rules;
      const quorum = quorumOf(rules, electorate, valid);
      if (quorum.quorumMet === false && !e.tallyForcedAt) throw LifecycleService.quorumShortfall();
      const specs = await this.specs(tx, id, rules);
      const reissueCount = reissued._sum.reissueCount ?? 0;
      // 발급한 투표권보다 표가 많을 수는 없다. 많다면 발급 키가 새었다는 뜻이므로 결과로 저장하지 않는다.
      if (ballots > issued + reissueCount) {
        throw unprocessable("BALLOTS_EXCEED_ISSUED", "집계된 표가 발급한 투표권보다 많습니다. 결과를 저장하지 않았습니다.");
      }
      // 오차 = (발급 − 표) + 재발급 + 무자격 (DESIGN 8.4)
      const error = issued - ballots + reissueCount + ineligible;
      // 오차가 한도를 넘으면 결과로 저장하지 않는다. 발급한 투표권에 견줘 표가 크게 모자라면 게시판에서 표가 빠졌을 수 있다.
      const allowed = errorAllowance(rules, electorate);
      if (error > allowed) {
        throw unprocessable("ERROR_LIMIT_EXCEEDED", `오차(${error}건)가 한도(${allowed}건)를 넘습니다. 결과를 저장하지 않았습니다.`);
      }
      const contests: Outcome["contests"] = outcomeOf(expected.contests.map((c) => c.title ?? ""), counts)
        .map((c, k) => (isRanked(expected.contests[k]) ? rankedContestOutcome(expected.contests[k], counts[k]) : c));
      const outcome: Outcome = {
        turnoutPct: pct(valid, electorate), quorum, contests,
        decisions: contests.map((c, k) => decisionOf(c, specs[k], counts[k] ?? [], electorate)),
      };
      await tx.tallyResult.create({
        data: {
          electionId: id, electorateCount: electorate, issuedCount: issued, ballotCount: ballots, ineligibleCount: ineligible,
          errorRatePct: electorate ? Math.round((error * 100_000) / electorate) / 1000 : 0,
          // 오차만큼의 표가 전부 1위에게서 빠지거나 2위에게 더해졌다고 가정해도 순위가 유지되는가 (빠진 표도 센다)
          robustToError: robust(contests, error),
          counts, outcome: outcome as unknown as Prisma.InputJsonObject, boardHeadHash,
        },
      });
      await tx.tallyProgress.deleteMany({ where: { electionId: id } });
      await tx.election.update({ where: { id }, data: { status: "TALLIED" } });
      await this.audit.append({
        actorId: user.id, action: "election.tally", resourceType: "ELECTION", resourceId: id,
        // decryptedBy: 문턱 방식에서 조각을 낸 위원 번호 (게시판의 tally.trustees). 전원 방식에서는 전원이라 적지 않는다
        detail: { boardHeadHash, entries: board.entries.length, ballots, issued, electorate, counts, ...(board.tally?.trustees ? { decryptedBy: board.tally.trustees } : {}) },
      }, tx);
      return { id, status: "TALLIED" };
    });
  }

  /**
   * 순위 선택 문항에서 최저 득표가 같아 탈락자를 정하지 못했을 때, 선거관리 기구가 정한 탈락 순서(추첨 등)를 넣고 다시 계산한다.
   * 개표한 뒤 공표하기 전에만 할 수 있다. 순서는 결과와 함께 공개되어 누구나 같은 계산을 해 볼 수 있다.
   */
  async tieBreak(user: RequestUser, id: string, contest: number, order: number[]) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      if (e.status === "PUBLISHED") throw conflict("ALREADY_PUBLISHED", "이미 공표한 선거입니다.");
      if (e.status !== "TALLIED") throw conflict("NOT_TALLIED", "개표를 마친 뒤에 정할 수 있습니다.");
      const r = await tx.tallyResult.findUniqueOrThrow({ where: { electionId: id } });
      const c = electionJsonOf(e)!.contests[contest];
      if (!c || !isRanked(c)) throw badRequest("순위 선택 문항이 아닙니다.", "NOT_RANKED");
      if (order.some((o) => o >= c.options.length)) throw badRequest("없는 후보 번호가 있습니다.", "INVALID_ORDER");
      const counts = (r.counts as number[][])[contest];
      // 규칙만으로 탈락자가 정해지는 문항에는 바깥의 결정을 끼워 넣을 수 없다.
      if (rankedContestOutcome(c, counts).ranked.status !== "tie") throw conflict("NO_TIE", "이 문항에는 정할 동률이 없습니다.");
      const next = rankedContestOutcome(c, counts, order);
      const outcome = r.outcome as unknown as Outcome;
      outcome.contests[contest] = next;
      // 판정도 새 탈락 순서로 다시 낸다 (예전 결과에는 decisions 가 없을 수 있다)
      if (Array.isArray(outcome.decisions)) outcome.decisions[contest] = rankedDecision(next.ranked, next.total);
      await tx.tallyResult.update({
        where: { electionId: id },
        data: { outcome: outcome as unknown as Prisma.InputJsonObject, robustToError: robust(outcome.contests, r.issuedCount - r.ballotCount + r.ineligibleCount) },
      });
      await this.audit.append({
        actorId: user.id, action: "election.tally.tiebreak", resourceType: "ELECTION", resourceId: id,
        detail: { contest, order, status: next.ranked.status, winner: next.ranked.winner, tied: next.ranked.tied },
      }, tx);
      return { id, status: "TALLIED", contest: next };
    });
  }

  async publish(user: RequestUser, id: string) {
    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      if (e.status === "PUBLISHED") throw conflict("ALREADY_PUBLISHED", "이미 공표한 선거입니다.");
      if (e.status !== "TALLIED") throw conflict("NOT_TALLIED", "개표를 마친 뒤에 공표할 수 있습니다.");
      const now = this.clock.now();
      await tx.tallyResult.update({ where: { electionId: id }, data: { publishedAt: now } });
      await tx.election.update({ where: { id }, data: { status: "PUBLISHED" } });
      await this.audit.append({ actorId: user.id, action: "election.publish", resourceType: "ELECTION", resourceId: id }, tx);
      return { id, status: "PUBLISHED" };
    });
  }

  /** 개표는 했지만 아직 공표하지 않은 결과. 공표할 사람이 내용을 보고, 동률이 있으면 결정을 넣는 데 쓴다. */
  async preview(id: string): Promise<ResultResponse> {
    const e = await this.prisma.election.findUnique({ where: { id }, include: { extensions: { orderBy: { round: "asc" } } } });
    const r = await this.prisma.tallyResult.findUnique({ where: { electionId: id } });
    if (!e || !r) throw notFound("개표 결과가 없습니다.");
    return {
      status: e.status, visibility: e.visibility, ballotType: e.ballotType,
      counts: r.counts as number[][], outcome: r.outcome, electorate: r.electorateCount, issued: r.issuedCount,
      ballots: r.ballotCount, boardHeadHash: r.boardHeadHash, publishedAt: r.publishedAt,
      extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason, forcedTally: forcedTallyOf(e),
    };
  }

  /**
   * 공표된 결과 또는 종결 공고. 공개 범위가 PUBLIC 이면 로그인 없이 볼 수 있다.
   * - 공표됨: 득표와 판정.
   * - 미개표 종결: 표를 열지 않았으므로 득표는 없고 투표율과 개표 기준, 사유만.
   * - 취소: 사유만. 무효 처리: 사유만(공표했던 득표는 내리고, 감사 기록에는 남는다).
   * 그 밖에는 404.
   */
  async result(id: string): Promise<ResultResponse> {
    const e = await this.prisma.election.findUnique({ where: { id }, include: { extensions: { orderBy: { round: "asc" } } } });
    if (!e) throw notFound("공표된 결과가 없습니다.");
    const tail = { extensions: e.extensions.map(extensionDto), endedAt: e.endedAt, endedReason: e.endedReason, forcedTally: forcedTallyOf(e) };
    const none = { counts: null, boardHeadHash: null, ballots: null, publishedAt: null };
    if (e.status === "CLOSED_UNOPENED") {
      const t = await this.turnoutOf(this.prisma, id);
      return {
        status: e.status, visibility: e.visibility, ballotType: e.ballotType, ...none, electorate: t.electorate, issued: t.issued,
        outcome: { turnoutPct: pct(t.valid, t.electorate), quorum: quorumOf(e.rules as Rules, t.electorate, t.valid), contests: [], decisions: [] },
        ...tail,
      };
    }
    // 초안에서 취소한 선거는 공고한 적이 없다
    if ((e.status === "CANCELLED" && e.frozenAt) || e.status === "INVALIDATED") {
      return { status: e.status, visibility: e.visibility, ballotType: e.ballotType, ...none, electorate: null, issued: null, outcome: null, ...tail };
    }
    const r = await this.prisma.tallyResult.findUnique({ where: { electionId: id } });
    if (e.status !== "PUBLISHED" || !r || !r.publishedAt) throw notFound("공표된 결과가 없습니다.");
    return {
      status: e.status, visibility: e.visibility, ballotType: e.ballotType,
      counts: r.counts as number[][], outcome: r.outcome, electorate: r.electorateCount, issued: r.issuedCount,
      ballots: r.ballotCount, boardHeadHash: r.boardHeadHash, publishedAt: r.publishedAt, ...tail,
    };
  }

  /**
   * 기명투표에서 누가 무엇을 골랐는지. 개표한 뒤에만, result.view_ballots 권한이 있는 사람만 본다(컨트롤러).
   * 개표 전에는 관리자도 볼 수 없다: 개표 기준에 못 미쳐 미개표로 끝나면 선택이 끝내 드러나지 않아야 한다 (DESIGN 8.3).
   * 볼 때마다 감사 로그를 남긴다.
   */
  async openBallots(user: RequestUser, id: string): Promise<OpenBallotList> {
    const e = await this.prisma.election.findUnique({
      where: { id }, include: { contests: { orderBy: { order: "asc" }, include: { options: { orderBy: { order: "asc" } } } } },
    });
    if (!e) throw notFound("선거를 찾을 수 없습니다.");
    if (e.ballotType !== "OPEN") throw badRequest("비밀투표에는 기명 기록이 없습니다.", "NOT_OPEN_BALLOT");
    if (e.status !== "TALLIED" && e.status !== "PUBLISHED") throw conflict("NOT_TALLIED", "개표한 뒤에 볼 수 있습니다.");
    const [rows, entries] = await Promise.all([
      this.prisma.openBallot.findMany({ where: { electionId: id } }),
      this.prisma.electorateEntry.findMany({ where: { electionId: id, userId: { not: null } } }),
    ]);
    const byUser = new Map(entries.map((x) => [x.userId, x]));
    const ballots = rows.flatMap((r) => {
      const entry = byUser.get(r.userId);
      return entry ? [{ studentId: entry.studentId, name: entry.name, category: entry.category, choices: r.choices as number[], excluded: entry.ineligibleAt !== null }] : [];
    }).sort((a, b) => a.studentId.localeCompare(b.studentId));
    await this.audit.append({ actorId: user.id, action: "openballot.view", resourceType: "ELECTION", resourceId: id, detail: { count: ballots.length } });
    return {
      contests: e.contests.map((c) => ({
        title: c.title, type: c.type, options: c.options.map((o) => ({ label: o.label, number: o.number, materials: materialsOf(o.detail) })),
      })),
      ballots,
    };
  }
}
