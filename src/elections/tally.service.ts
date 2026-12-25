import { Injectable } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { type BoardJson, genesis } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { BoxClient } from "../box/box-client.js";
import { canonicalJson } from "../common/canonical.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { ApiError, badRequest, conflict, notFound, unprocessable } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import { type CheckResult, type CheckState, resumeBoardCheck } from "./board-check.js";
import type { ResultResponse, TallyResponse } from "./dto.js";
import { electionJsonOf, ElectionsService } from "./elections.service.js";
import { isRanked, rankedContestOutcome, type RankedContestOutcome } from "./ranked.js";
import { effectiveStatus, pct, quorumOf, type Rules } from "./status.js";

export type ContestOutcome = { title: string; total: number; leading: number[]; tie: boolean; margin: number };
export type Outcome = {
  turnoutPct: number;
  quorum: { quorumPct: number | null; quorumMet: boolean | null };
  /** 순위 선택 문항은 조합별 표 수로 계산한 탈락·이양 결과(ranked)가 함께 들어 있다 */
  contests: (ContestOutcome | RankedContestOutcome)[];
};

/** 무자격 표가 가장 불리하게 들어갔다고 가정하고 빼도 결과가 유지되는가 (DESIGN 8.4) */
const robust = (contests: Outcome["contests"], ineligible: number) => ineligible === 0 || contests.every((c) => c.margin > ineligible);

/** 문항별 최다 득표 선택지. 당선·가결 판정(과반, 2/3 등)은 다음 단계에서 winRule 로 구현한다. */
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
  ) {}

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
    const expected = electionJsonOf(before)!;

    const fail = async (status: number, code: string, message: string, detail?: string): Promise<never> => {
      await this.audit.append({ actorId: user.id, action: "election.tally.failed", resourceType: "ELECTION", resourceId: id, detail: { code, ...(detail ? { detail } : {}) } });
      throw new ApiError(status, code, message);
    };

    const board: BoardJson = await this.box.getBoard(id);
    if (board?.format !== "gpyo-board/v1" || !Array.isArray(board.entries)) return fail(502, "BOARD_INVALID", "투표함의 게시판 형식이 올바르지 않습니다.");
    if (canonicalJson(board.election) !== canonicalJson(expected)) {
      return fail(502, "BOARD_MISMATCH", "게시판의 선거 정보가 확정할 때 등록한 것과 다릅니다.");
    }
    if (!board.tally) throw conflict("TALLY_NOT_READY", "개표 위원 전원의 부분 복호화가 아직 모이지 않았습니다.");
    const boardHeadHash = board.entries.length ? board.entries[board.entries.length - 1].chainHash : genesis(id);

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

    return this.prisma.$transaction(async (tx) => {
      const e = await this.elections.lock(tx, id);
      if (e.status !== "FROZEN") throw conflict("ALREADY_TALLIED", "이미 개표한 선거입니다.");
      const [electorate, issued, ineligible, reissued] = await Promise.all([
        tx.electorateEntry.count({ where: { electionId: id } }),
        tx.electorateEntry.count({ where: { electionId: id, tokenIssuedAt: { not: null } } }),
        tx.electorateEntry.count({ where: { electionId: id, tokenIssuedAt: { not: null }, ineligibleAt: { not: null } } }),
        tx.electorateEntry.aggregate({ where: { electionId: id }, _sum: { reissueCount: true } }),
      ]);
      const reissueCount = reissued._sum.reissueCount ?? 0;
      // 발급한 투표권보다 표가 많을 수는 없다. 많다면 발급 키가 새었다는 뜻이므로 결과로 저장하지 않는다.
      if (ballots > issued + reissueCount) {
        throw unprocessable("BALLOTS_EXCEED_ISSUED", "집계된 표가 발급한 투표권보다 많습니다. 결과를 저장하지 않았습니다.");
      }
      // 오차 = (발급 − 표) + 재발급 + 무자격 (DESIGN 8.4)
      const error = issued - ballots + reissueCount + ineligible;
      const contests: Outcome["contests"] = outcomeOf(expected.contests.map((c) => c.title ?? ""), counts)
        .map((c, k) => (isRanked(expected.contests[k]) ? rankedContestOutcome(expected.contests[k], counts[k]) : c));
      const outcome: Outcome = {
        turnoutPct: pct(issued, electorate),
        quorum: quorumOf(e.rules as Rules, electorate, issued),
        contests,
      };
      await tx.tallyResult.create({
        data: {
          electionId: id, electorateCount: electorate, issuedCount: issued, ballotCount: ballots, ineligibleCount: ineligible,
          errorRatePct: electorate ? Math.round((error * 100_000) / electorate) / 1000 : 0,
          // 무자격 표가 전부 1위에게 갔다고 가정하고 빼도 순위가 유지되는가
          robustToError: robust(contests, ineligible),
          counts, outcome: outcome as unknown as Prisma.InputJsonObject, boardHeadHash,
        },
      });
      await tx.tallyProgress.deleteMany({ where: { electionId: id } });
      await tx.election.update({ where: { id }, data: { status: "TALLIED" } });
      await this.audit.append({
        actorId: user.id, action: "election.tally", resourceType: "ELECTION", resourceId: id,
        detail: { boardHeadHash, entries: board.entries.length, ballots, issued, electorate, counts },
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
      await tx.tallyResult.update({
        where: { electionId: id },
        data: { outcome: outcome as unknown as Prisma.InputJsonObject, robustToError: robust(outcome.contests, r.ineligibleCount) },
      });
      await this.audit.append({
        actorId: user.id, action: "election.tally.tiebreak", resourceType: "ELECTION", resourceId: id,
        detail: { contest, order, status: next.ranked.status, winner: next.ranked.winner, tied: next.ranked.tied },
      }, tx);
      return { id, status: "TALLIED", contest: next };
    });
  }

  /** 개표는 했지만 아직 공표하지 않은 결과. 공표할 사람이 내용을 보고, 동률이 있으면 결정을 넣는 데 쓴다. */
  async preview(id: string): Promise<ResultResponse> {
    const r = await this.prisma.tallyResult.findUnique({ where: { electionId: id } });
    if (!r) throw notFound("개표한 결과가 없습니다.");
    return {
      counts: r.counts as number[][], outcome: r.outcome, electorate: r.electorateCount, issued: r.issuedCount,
      ballots: r.ballotCount, boardHeadHash: r.boardHeadHash, publishedAt: r.publishedAt,
    };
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

  /** 공표된 결과. 공표 전에는 404. */
  async result(id: string): Promise<ResultResponse> {
    const r = await this.prisma.tallyResult.findUnique({ where: { electionId: id } });
    if (!r || !r.publishedAt) throw notFound("공표된 결과가 없습니다.");
    return {
      counts: r.counts as number[][], outcome: r.outcome, electorate: r.electorateCount, issued: r.issuedCount,
      ballots: r.ballotCount, boardHeadHash: r.boardHeadHash, publishedAt: r.publishedAt,
    };
  }
}
