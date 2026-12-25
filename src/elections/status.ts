import type { ElectionStatus } from "@prisma/client";

/** v0 에서 쓰는 상태 */
export type EffectiveStatus = "DRAFT" | "FROZEN" | "OPEN" | "CLOSED" | "TALLIED" | "PUBLISHED" | ElectionStatus;

/**
 * 보여 주는 상태. DB 에는 DRAFT / FROZEN / TALLIED / PUBLISHED 만 저장하고,
 * OPEN / CLOSED 는 확정된 선거의 시작·종료 시각으로 정한다 (opensAt ≤ now < closesAt 이면 OPEN).
 * 확정한 뒤 선거인 명부를 비운 선거(electorateEmpty)는 명부가 다시 생길 때까지 열리지 않고 FROZEN 에 머문다.
 */
export function effectiveStatus(e: { status: ElectionStatus; opensAt: Date; closesAt: Date; electorateEmpty?: boolean }, now: Date): EffectiveStatus {
  if (e.status !== "FROZEN") return e.status;
  if (now < e.opensAt || e.electorateEmpty === true) return "FROZEN";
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
  /** 연장 허용. max = 연장 횟수 한도(기본 1), maxMinutes = 한 번에 늘릴 수 있는 시간(없으면 본 투표 기간) */
  extension?: { enabled?: boolean; max?: number; maxMinutes?: number };
  /** 기권 선택지를 두었는지. 당선·가결 판정에서 기권을 유효 투표에서 뺀다 */
  abstain?: boolean;
  /** 투표자 명단 추출. whileOpen 이면 투표 중에도 뽑을 수 있다(기본은 마감 후에만) */
  voterList?: { enabled?: boolean; whileOpen?: boolean };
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

/** 연장 설정을 읽는다. 켜져 있지 않으면 null. */
export function extensionRuleOf(rules: Rules): { max: number; maxMinutes: number | null } | null {
  const x = rules.extension;
  if (!x || x.enabled !== true) return null;
  const max = Number.isInteger(x.max) && (x.max as number) >= 1 ? Math.min(x.max as number, 10) : 1;
  const maxMinutes = typeof x.maxMinutes === "number" && x.maxMinutes > 0 ? x.maxMinutes : null;
  return { max, maxMinutes };
}

/** 다자 승인을 걸 수 있는 행위 (DESIGN 7.4) */
export const APPROVAL_KINDS = [
  "MANUAL_APPROVAL", "ROSTER_CHANGE_AFTER_FREEZE", "EXTEND", "EARLY_CLOSE", "CANCEL", "CLOSE_UNOPENED", "INVALIDATE", "EXPORT_VOTER_LIST",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export const MAX_APPROVERS = 5;

/** 행위에 필요한 승인자 수(1 = 단독 처리). 설정에 없으면 1. */
export function approversOf(approvalRules: unknown, kind: ApprovalKind): number {
  const r = (approvalRules && typeof approvalRules === "object" ? approvalRules : {}) as Record<string, unknown>;
  const n = r[kind];
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? Math.min(n, MAX_APPROVERS) : 1;
}

/**
 * 발의자 말고 더 필요한 승인 수. 0 이면 발의한 사람이 바로 실행한다.
 * 승인자 수가 2 이상이면 기본은 발의자를 세지 않고(다른 사람 n명), countProposer 를 켜면 발의자를 한 명으로 센다(다른 사람 n-1명).
 */
export function approvalsBeyondProposer(approvalRules: unknown, kind: ApprovalKind): number {
  const n = approversOf(approvalRules, kind);
  if (n <= 1) return 0;
  const count = (approvalRules as { countProposer?: unknown } | null)?.countProposer === true;
  return count ? n - 1 : n;
}
