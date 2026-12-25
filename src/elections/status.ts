import type { ElectionStatus } from "@prisma/client";

/** v0 에서 쓰는 상태 */
export type EffectiveStatus = "DRAFT" | "FROZEN" | "OPEN" | "CLOSED" | "TALLIED" | "PUBLISHED" | ElectionStatus;

/**
 * 보여 주는 상태. DB 에는 DRAFT / FROZEN / TALLIED / PUBLISHED 만 저장하고,
 * OPEN / CLOSED 는 확정된 선거의 시작·종료 시각으로 정한다 (opensAt ≤ now < closesAt 이면 OPEN).
 */
export function effectiveStatus(e: { status: ElectionStatus; opensAt: Date; closesAt: Date }, now: Date): EffectiveStatus {
  if (e.status !== "FROZEN") return e.status;
  if (now < e.opensAt) return "FROZEN";
  if (now < e.closesAt) return "OPEN";
  return "CLOSED";
}

export type Rules = {
  /** 표 수정(재투표) 허용 → ElectionJson.allowRevote */
  revote?: boolean;
  /** 개표 기준. strict 이면 "초과", 아니면 "이상" */
  quorum?: { enabled?: boolean; turnoutPct?: number; strict?: boolean };
  /** 조기 종료 허용 */
  allowEarlyClose?: boolean;
  [k: string]: unknown;
};

/** 개표 기준 충족 여부. 기준이 없으면 null. 부동소수 오차를 피하려고 정수로 비교한다. */
export function quorumOf(rules: Rules, electorate: number, voted: number): { quorumPct: number | null; quorumMet: boolean | null } {
  const q = rules.quorum;
  if (!q?.enabled || typeof q.turnoutPct !== "number") return { quorumPct: null, quorumMet: null };
  const lhs = voted * 100;
  const rhs = q.turnoutPct * electorate;
  return { quorumPct: q.turnoutPct, quorumMet: electorate > 0 && (q.strict ? lhs > rhs : lhs >= rhs) };
}

/** 소수 첫째 자리까지의 백분율 */
export const pct = (part: number, whole: number): number => (whole > 0 ? Math.round((part * 1000) / whole) / 10 : 0);
