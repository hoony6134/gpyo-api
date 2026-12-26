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
  /**
   * 오차 한도(%): 오차 = (발급 − 표) + 재발급 + 무자격 이 선거인 수의 이 비율을 넘으면 마감 공고를 적지 않고 개표하지 않는다.
   * 적지 않으면 DEFAULT_ERROR_LIMIT_PCT. 한 건의 오차는 선거인 수와 무관하게 받아들인다(errorAllowance).
   */
  errorLimitPct?: number;
  /** 투표자 명단 추출. whileOpen 이면 투표 중에도 뽑을 수 있다(기본은 마감 후에만) */
  voterList?: { enabled?: boolean; whileOpen?: boolean };
  /** 투표율 마일스톤. 보여 주기만 하고 개표를 막지 않는다 */
  milestones?: unknown;
  [k: string]: unknown;
};

export const DEFAULT_ERROR_LIMIT_PCT = 10;

/**
 * 받아들이는 오차의 건수. 발급한 투표권보다 게시판의 표가 이보다 더 모자라면 게시판에서 표가 빠졌다고 보고 멈춘다.
 * 투표권을 받고 표를 내지 않은 사람이 한 명 있는 것만으로 작은 선거가 멈추지 않도록 한 건은 언제나 받아들인다.
 */
export function errorAllowance(rules: Rules, electorate: number): number {
  const pct = typeof rules.errorLimitPct === "number" && rules.errorLimitPct >= 0 ? Math.min(rules.errorLimitPct, 100) : DEFAULT_ERROR_LIMIT_PCT;
  return Math.max(1, Math.floor((pct * electorate) / 100));
}

/** 개표 기준 충족 여부. 기준이 없으면 null. 부동소수 오차를 피하려고 정수로 비교한다. */
export function quorumOf(rules: Rules, electorate: number, voted: number): { quorumPct: number | null; quorumMet: boolean | null } {
  const q = rules.quorum;
  if (!q?.enabled || typeof q.turnoutPct !== "number") return { quorumPct: null, quorumMet: null };
  const lhs = voted * 100;
  const rhs = q.turnoutPct * electorate;
  return { quorumPct: q.turnoutPct, quorumMet: electorate > 0 && (q.strict ? lhs > rhs : lhs >= rhs) };
}

/** 마일스톤: 투표율이 어디까지 왔는지 보여 주는 표시. 개표나 공표를 막지 않는다. */
export type Milestone = { percent: number; label?: string };
export const MAX_MILESTONES = 5;
export const MILESTONE_LABEL_MAX = 20;

/**
 * 설정에 적힌 마일스톤을 검사해 낮은 것부터 돌려준다. 잘못됐으면 무엇이 잘못됐는지 문장으로 던진다(호출한 쪽이 400 으로 바꾼다).
 * 퍼센트는 0 초과 100 이하이고 소수 첫째 자리까지, 서로 달라야 하고, 이름은 20자까지, 모두 5개까지.
 */
export function parseMilestones(raw: unknown): Milestone[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new Error("마일스톤은 목록이어야 합니다.");
  if (raw.length > MAX_MILESTONES) throw new Error(`마일스톤은 ${MAX_MILESTONES}개까지 둘 수 있습니다.`);
  const out: Milestone[] = [];
  for (const m of raw as { percent?: unknown; label?: unknown }[]) {
    const p = m?.percent;
    if (typeof p !== "number" || !Number.isFinite(p) || p <= 0 || p > 100 || Math.abs(p * 10 - Math.round(p * 10)) > 1e-9)
      throw new Error("마일스톤의 투표율은 0보다 크고 100 이하이며, 소수 첫째 자리까지 적을 수 있습니다.");
    const percent = Math.round(p * 10) / 10;
    if (out.some((x) => x.percent === percent)) throw new Error("같은 투표율의 마일스톤이 두 번 있습니다.");
    if (m.label !== undefined && m.label !== null && typeof m.label !== "string") throw new Error("마일스톤의 이름은 글자여야 합니다.");
    const label = typeof m.label === "string" ? m.label.trim() : "";
    if ([...label].length > MILESTONE_LABEL_MAX) throw new Error(`마일스톤의 이름은 ${MILESTONE_LABEL_MAX}자까지 적을 수 있습니다.`);
    out.push(label ? { percent, label } : { percent });
  }
  return out.sort((a, b) => a.percent - b.percent);
}

/** 저장된 설정에서 마일스톤을 읽는다. 저장할 때 검사했으므로 잘못된 값이면 없는 것으로 본다. */
export function milestonesOf(rules: Rules): Milestone[] {
  try {
    return parseMilestones(rules.milestones);
  } catch {
    return [];
  }
}

export type MilestoneProgress = Milestone & { reached: boolean; remaining: number };

/**
 * 마일스톤마다 도달했는지와 도달까지 남은 사람 수.
 * 개표 기준(quorumOf)과 같은 셈법이다: 정수로 견주고, "이상"이면 도달. 남은 수는 그 투표율이 되는 가장 적은 사람 수에서 뺀다.
 */
export function milestoneProgress(milestones: Milestone[], electorate: number, voted: number): MilestoneProgress[] {
  return milestones.map((m) => {
    const tenths = Math.round(m.percent * 10);
    const needed = Math.ceil((tenths * electorate) / 1000);
    return { ...m, reached: electorate > 0 && voted * 1000 >= tenths * electorate, remaining: Math.max(0, needed - voted) };
  });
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
  "FREEZE", "FORCE_TALLY",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];
export const MAX_APPROVERS = 5;

/**
 * 행위에 필요한 승인자 수(1 = 단독 처리). 설정에 없으면 1.
 * 강제 개표가 생기기 전에 확정한 선거에는 그 설정이 없다. 확정한 설정은 바꿀 수 없으므로, 같은 상황에서 쓰는 미개표 종결의 수를 따른다.
 */
export function approversOf(approvalRules: unknown, kind: ApprovalKind): number {
  const r = (approvalRules && typeof approvalRules === "object" ? approvalRules : {}) as Record<string, unknown>;
  const n = r[kind] ?? (kind === "FORCE_TALLY" ? r.CLOSE_UNOPENED : undefined);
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
