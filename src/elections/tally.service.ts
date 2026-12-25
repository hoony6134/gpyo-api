import { Injectable } from "@nestjs/common";
import { type BoardJson, genesis, verifyBoard } from "gpyo-crypto";
import { AuditService } from "../audit/audit.service.js";
import type { RequestUser } from "../auth/decorators.js";
import { BoxClient } from "../box/box-client.js";
import { canonicalJson } from "../common/canonical.js";
import { Clock } from "../common/clock.js";
import { ApiError, conflict, notFound, unprocessable } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import type { ResultResponse } from "./dto.js";
import { electionJsonOf, ElectionsService } from "./elections.service.js";
import { effectiveStatus, pct, quorumOf, type Rules } from "./status.js";

export type ContestOutcome = { title: string; total: number; leading: number[]; tie: boolean; margin: number };
export type Outcome = {
  turnoutPct: number;
  quorum: { quorumPct: number | null; quorumMet: boolean | null };
  contests: ContestOutcome[];
};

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
    private readonly audit: AuditService,
    private readonly box: BoxClient,
    private readonly elections: ElectionsService,
  ) {}

  /**
   * 개표 결과 저장. 투표함의 게시판을 받아
   *  1) 게시판의 선거 정보(발급 키·위원 키·문항)가 확정할 때 등록한 것과 같은지 대조하고,
   *  2) verifyBoard 로 서명·증명·체인·복호화 증명·득표를 모두 다시 확인한 뒤
   * 결과를 저장한다. 이 서비스는 표를 열 수 없다: 득표는 위원들의 부분 복호화로만 나온다.
   */
  async tally(user: RequestUser, id: string) {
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
    let counts: number[][];
    try {
      counts = verifyBoard(board);
    } catch (err) {
      return fail(422, "BOARD_INVALID", "게시판 검증에 실패했습니다. 결과를 저장하지 않았습니다.", err instanceof Error ? err.message : undefined);
    }
    const ballots = counts[0].reduce((a, b) => a + b, 0);
    const boardHeadHash = board.entries.length ? board.entries[board.entries.length - 1].chainHash : genesis(id);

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
      const contests = outcomeOf(expected.contests.map((c) => c.title ?? ""), counts);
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
          robustToError: ineligible === 0 || contests.every((c) => c.margin > ineligible),
          counts, outcome, boardHeadHash,
        },
      });
      await tx.election.update({ where: { id }, data: { status: "TALLIED" } });
      await this.audit.append({
        actorId: user.id, action: "election.tally", resourceType: "ELECTION", resourceId: id,
        detail: { boardHeadHash, entries: board.entries.length, ballots, issued, electorate, counts },
      }, tx);
      return { id, status: "TALLIED" };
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
