// 명부 없는 선거 (electorateMode = OPEN): 로그인한 사람은 누구나 투표권을 받는다.
// 분모는 관리자가 적은 전체 학생 수이고, 마감 뒤 무효로 표시한 참여자는 유효 참여 수에서만 뺀다(표는 빼지 않는다).
import type { Election } from "@prisma/client";
import { canonicalJson, sha256Hex } from "../common/canonical.js";
import type { PrismaService, Tx } from "../common/prisma.service.js";
import { type ContestSpec, decideContest, type DecisionResult } from "./outcome.js";
import { quorumOf, type Rules } from "./status.js";

export const ELECTORATE_MODES = ["ROSTER", "OPEN"] as const;
export const ELECTORATE_TOTAL_MAX = 10_000_000;
export const ELECTORATE_NOTE_MAX = 200;

export type ModeFields = Pick<Election, "id" | "electorateMode" | "electorateTotal">;

/**
 * 투표율을 셀 때 쓰는 수.
 * - electorate: 분모. 명부 방식이면 명부의 행 수, 명부 없는 선거면 관리자가 적은 전체 학생 수.
 * - issued: 투표권을 받은 사람 수(기명투표는 표를 낸 사람 수).
 * - invalid: 무효로 표시한 참여자 수. 명부 방식에서는 늘 0.
 * - valid: issued − invalid. 투표율, 개표 기준, 마일스톤은 이 수로 견준다.
 */
export type TurnoutCounts = { electorate: number; issued: number; invalid: number; valid: number };

export async function turnoutCounts(db: Tx | PrismaService, e: ModeFields): Promise<TurnoutCounts> {
  const open = e.electorateMode === "OPEN";
  const [rows, issued, invalid] = await Promise.all([
    open ? 0 : db.electorateEntry.count({ where: { electionId: e.id } }),
    db.electorateEntry.count({ where: { electionId: e.id, tokenIssuedAt: { not: null } } }),
    open ? db.electorateEntry.count({ where: { electionId: e.id, tokenIssuedAt: { not: null }, invalidAt: { not: null } } }) : 0,
  ]);
  return { electorate: open ? (e.electorateTotal ?? 0) : rows, issued, invalid, valid: issued - invalid };
}

/** 선거 id 만 아는 곳에서 쓴다. 선거가 없으면 모두 0. */
export async function turnoutCountsById(db: Tx | PrismaService, electionId: string): Promise<TurnoutCounts> {
  const e = await db.election.findUnique({ where: { id: electionId }, select: { id: true, electorateMode: true, electorateTotal: true } });
  return e ? turnoutCounts(db, e) : { electorate: 0, issued: 0, invalid: 0, valid: 0 };
}

/**
 * 명부 없는 선거의 rosterHash. 명부가 없으므로 확정할 때 굳힌 분모와 그 출처를 가리킨다.
 * 누구나 공고의 수와 출처 글로 같은 값을 다시 계산할 수 있다.
 */
export function openRosterHash(total: number, note: string): string {
  return sha256Hex(canonicalJson({ electorateMode: "OPEN", electorateTotal: total, electorateNote: note }));
}

/** 개표 기준을 넘는 가장 적은 참여 수. 기준이 없으면 null. quorumOf 와 같은 정수 셈법을 그대로 쓴다. */
export function quorumNeeded(rules: Rules, electorate: number): number | null {
  const pct = quorumOf(rules, electorate, 0).quorumPct;
  if (pct === null || electorate <= 0) return null;
  const met = (n: number) => quorumOf(rules, electorate, n).quorumMet === true;
  let n = Math.max(0, Math.ceil((pct * electorate) / 100));
  while (!met(n) && n <= electorate) n += 1;
  while (n > 0 && met(n - 1)) n -= 1;
  return n;
}

export type InvalidImpact = {
  /** 1위와 2위의 표 차이 (순위 선택은 당선이 뒤집히는 데 필요한 표 수의 하한) */
  margin: number;
  /** 무효로 표시한 참여자의 표가 이 문항의 결과를 바꿀 수 있는가 */
  atRisk: boolean;
  /** 가장 불리하게 가정해도 결과가 같은가. 계산할 수 없는 문항(순위 선택)은 null */
  holds: boolean | null;
  /** 가장 불리한 가정에서의 판정. 계산할 수 없으면 null */
  worstCase: { result: DecisionResult; winner: number | null; votes: number; needed: number | null } | null;
};

/**
 * 무효로 표시한 참여자 m명의 표가 결과에 가장 불리하게 들어 있었다고 가정했을 때 판정이 그대로인가 (DESIGN 8.6).
 * 누가 무엇을 골랐는지 몰라도 할 수 있는 계산이다. 표는 실제로 빼지 않는다.
 *
 * - 당선·가결된 문항: m표가 모두 당선(찬성) 쪽에 있었다고 보고 그만큼 뺀다.
 * - 당선자가 없는 문항(부결, 동률, 과반 미달): m표가 모두 다른 쪽에 있었다고 보고 그만큼 뺀다(득표가 많은 쪽부터, 그다음 기권).
 * - 순위 선택 문항은 표가 빠지면 탈락 순서가 달라질 수 있어 이 방법으로 계산하지 않고, m 이 표 차이 이상인지만 본다.
 */
export function invalidImpact(spec: ContestSpec, counts: number[], electorate: number, margin: number, m: number, ranked = false): InvalidImpact {
  if (ranked) return { margin, atRisk: m > 0 && m >= margin, holds: null, worstCase: null };
  const base = decideContest(spec, counts, electorate);
  const worst = [...counts];
  if (base.winner !== null) {
    worst[base.winner] = Math.max(0, (worst[base.winner] ?? 0) - m);
  } else {
    const candidates = spec.options.flatMap((o, i) => (o.abstain ? [] : [i]));
    const target = spec.type === "YES_NO" ? candidates[0] : base.leading[0];
    const others = [
      ...candidates.filter((i) => i !== target).sort((a, b) => (counts[b] ?? 0) - (counts[a] ?? 0)),
      ...spec.options.flatMap((o, i) => (o.abstain ? [i] : [])),
    ];
    let left = m;
    for (const i of others) {
      const take = Math.min(left, worst[i] ?? 0);
      worst[i] = (worst[i] ?? 0) - take;
      left -= take;
    }
  }
  const w = decideContest(spec, worst, electorate);
  const holds = m === 0 || (w.result === base.result && w.winner === base.winner);
  return { margin, atRisk: !holds, holds, worstCase: { result: w.result, winner: w.winner, votes: w.votes, needed: w.needed } };
}
