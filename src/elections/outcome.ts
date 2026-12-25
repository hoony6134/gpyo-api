// 당선·가결 판정 (DESIGN 8.1 "당선·가결 기준", 8.3). 득표와 설정만으로 계산하는 순수 함수라 누구나 같은 계산을 다시 할 수 있다.

/**
 * 당선·가결 기준.
 * - PLURALITY: 최다 득표 (과반을 요구하지 않는다)
 * - MAJORITY_VALID: 유효 투표(기권을 뺀 표)의 과반
 * - MAJORITY_CAST: 투표 참여자(기권을 포함한 표)의 과반
 * - MAJORITY_ELECTORATE: 전체 선거인의 과반
 * - TWO_THIRDS_VALID: 유효 투표의 3분의 2 이상
 */
export const WIN_RULE_KINDS = ["PLURALITY", "MAJORITY_VALID", "MAJORITY_CAST", "MAJORITY_ELECTORATE", "TWO_THIRDS_VALID"] as const;
export type WinRuleKind = (typeof WIN_RULE_KINDS)[number];
/** 판정에 적는 기준. RANKED 는 순위 선택 문항의 탈락·이양 규칙이며 winRule 로 고르는 값이 아니다. */
export type DecisionRule = WinRuleKind | "RANKED";

/** 찬반 문항이 무엇을 묻는가. CANDIDATE 면 단독 후보의 당선·낙선, MOTION 이면 안건의 가결·부결로 읽는다. */
export const WIN_SUBJECTS = ["MOTION", "CANDIDATE"] as const;
export type WinSubject = (typeof WIN_SUBJECTS)[number];

export type DecisionResult =
  | "ELECTED" // 단일 선택: 당선자가 정해졌다
  | "PASSED" // 찬반: 기준을 넘었다 (가결 / 당선)
  | "REJECTED" // 찬반: 기준을 넘지 못했다 (부결 / 낙선)
  | "TIE" // 단일 선택: 최다 득표가 여럿이다. 결선이나 선관위 결정이 필요하다
  | "NO_MAJORITY" // 단일 선택: 최다 득표자가 과반 기준을 넘지 못했다
  | "NO_VOTES"; // 셀 표가 없다

export type ContestSpec = {
  title: string;
  type: string; // "SINGLE" | "YES_NO"
  /** abstain 이면 기권 선택지: 투표 참여에는 세고 유효 투표에는 세지 않는다 */
  options: { label: string; abstain: boolean }[];
  winRule: unknown;
};

export type Decision = {
  rule: DecisionRule;
  subject: WinSubject;
  result: DecisionResult;
  /** 당선된 선택지의 순번. 찬반이면 가결일 때 찬성의 순번. 정해지지 않았으면 null */
  winner: number | null;
  /** 최다 득표 선택지(기권 제외). 동률이면 여럿 */
  leading: number[];
  /** 이 문항에 들어온 표 (기권 포함) */
  cast: number;
  /** 유효 투표 = 기권을 뺀 표 */
  valid: number;
  abstain: number;
  /** 기준의 분모. 최다 득표 기준이면 null */
  denominator: number | null;
  /** 기준을 넘는 데 필요한 최소 득표. 최다 득표 기준이면 null */
  needed: number | null;
  /** 기준과 견준 득표: 찬반이면 찬성, 단일 선택이면 최다 득표 */
  votes: number;
};

const isKind = (v: unknown): v is WinRuleKind => (WIN_RULE_KINDS as readonly unknown[]).includes(v);

/** 저장된 winRule 을 읽는다. 없거나 모르는 값이면 유형의 기본값: 단일 선택은 최다 득표, 찬반은 유효 투표 과반. */
export function winRuleOf(type: string, winRule: unknown): { kind: WinRuleKind; subject: WinSubject } {
  const w = (winRule && typeof winRule === "object" ? winRule : {}) as { kind?: unknown; subject?: unknown };
  const fallback: WinRuleKind = type === "YES_NO" ? "MAJORITY_VALID" : "PLURALITY";
  let kind = isKind(w.kind) ? w.kind : fallback;
  // 찬반에는 "최다 득표"가 없다. 찬성과 반대만 견주면 유효 투표 과반과 같다.
  if (type === "YES_NO" && kind === "PLURALITY") kind = "MAJORITY_VALID";
  return { kind, subject: w.subject === "CANDIDATE" ? "CANDIDATE" : "MOTION" };
}

/** 기준을 넘는 최소 득표. 과반은 "절반 초과", 3분의 2 는 "이상". */
function neededFor(kind: WinRuleKind, denominator: number): number {
  if (kind === "TWO_THIRDS_VALID") return Math.max(1, Math.ceil((denominator * 2) / 3));
  return Math.floor(denominator / 2) + 1;
}

/**
 * 문항 하나의 판정.
 *
 * - 찬반: 첫 번째 (기권이 아닌) 선택지를 찬성으로 본다. 찬성이 기준을 넘으면 PASSED, 아니면 REJECTED. 찬반 동수는 과반이 아니므로 REJECTED.
 * - 단일 선택: 기권을 뺀 선택지 가운데 최다 득표. 여럿이면 TIE, 과반 기준이 붙었는데 못 넘으면 NO_MAJORITY.
 * - 표가 하나도 없으면(찬반) 또는 후보가 얻은 표가 하나도 없으면(단일 선택) NO_VOTES.
 */
export function decideContest(spec: ContestSpec, counts: number[], electorate: number): Decision {
  const { kind, subject } = winRuleOf(spec.type, spec.winRule);
  const n = (i: number) => counts[i] ?? 0;
  const cast = spec.options.reduce((a, _, i) => a + n(i), 0);
  const abstain = spec.options.reduce((a, o, i) => a + (o.abstain ? n(i) : 0), 0);
  const valid = cast - abstain;
  const candidates = spec.options.flatMap((o, i) => (o.abstain ? [] : [i]));
  const denominator = kind === "PLURALITY" ? null : kind === "MAJORITY_CAST" ? cast : kind === "MAJORITY_ELECTORATE" ? electorate : valid;
  const needed = denominator === null ? null : neededFor(kind, denominator);
  const base = { rule: kind, subject, cast, valid, abstain, denominator, needed };

  if (spec.type === "YES_NO") {
    const yes = candidates[0] ?? 0;
    const votes = n(yes);
    const top = Math.max(0, ...candidates.map(n));
    const leading = top > 0 ? candidates.filter((i) => n(i) === top) : [];
    if (cast === 0) return { ...base, result: "NO_VOTES", winner: null, leading, votes };
    const passed = needed !== null && votes >= needed;
    return { ...base, result: passed ? "PASSED" : "REJECTED", winner: passed ? yes : null, leading, votes };
  }

  const top = Math.max(0, ...candidates.map(n));
  const leading = top > 0 ? candidates.filter((i) => n(i) === top) : [];
  if (leading.length === 0) return { ...base, result: "NO_VOTES", winner: null, leading, votes: 0 };
  if (leading.length > 1) return { ...base, result: "TIE", winner: null, leading, votes: top };
  if (needed !== null && top < needed) return { ...base, result: "NO_MAJORITY", winner: null, leading, votes: top };
  return { ...base, result: "ELECTED", winner: leading[0], leading, votes: top };
}

/** 선택지가 기권인지: `detail.abstain` 이 참이거나, 기권 선택지를 둔 선거에서 기호 없이 이름이 "기권"인 선택지 */
export function isAbstainOption(o: { label: string; number: number | null; detail: unknown }, rules: { abstain?: unknown }): boolean {
  const d = (o.detail && typeof o.detail === "object" ? o.detail : {}) as { abstain?: unknown };
  if (d.abstain === true) return true;
  return rules.abstain === true && o.number === null && o.label.trim() === "기권";
}

export function decideAll(specs: ContestSpec[], counts: number[][], electorate: number): Decision[] {
  return specs.map((s, k) => decideContest(s, counts[k] ?? [], electorate));
}

/** 순위 선택 문항의 탈락·이양 결과에서 필요한 부분 (gpyo-crypto 의 RankedOutcome) */
export type RankedSummary = {
  status: "elected" | "no-majority" | "tie";
  winner: number | null;
  tied: number[];
  blank: number;
  valid: number;
  rounds: { tallies: (number | null)[]; denominator: number }[];
};

/**
 * 순위 선택 문항의 판정. 계산은 탈락·이양 결과가 이미 했고, 여기서는 다른 문항과 같은 모양으로 줄여 적는다.
 * - elected: 마지막 단계에서 과반을 넘긴 후보가 당선.
 * - tie: 최저 득표가 같아 탈락자를 정하지 못했다. 선거관리 기구의 결정이 필요하다.
 * - no-majority: 끝까지 과반을 넘긴 후보가 없다.
 * 분모와 필요한 득표는 마지막 단계의 값이다.
 */
export function rankedDecision(r: RankedSummary, total: number): Decision {
  const last = r.rounds[r.rounds.length - 1];
  const denominator = last ? last.denominator : null;
  const top = last ? Math.max(0, ...last.tallies.map((t) => t ?? 0)) : 0;
  const leading = r.status === "elected" && r.winner !== null ? [r.winner] : r.status === "tie" ? r.tied : last ? last.tallies.flatMap((t, i) => (t !== null && t === top && top > 0 ? [i] : [])) : [];
  const base = {
    rule: "RANKED" as const, subject: "CANDIDATE" as const, cast: total, valid: r.valid, abstain: r.blank,
    denominator, needed: denominator === null ? null : Math.floor(denominator / 2) + 1, leading,
  };
  if (r.valid === 0) return { ...base, result: "NO_VOTES", winner: null, votes: 0 };
  if (r.status === "elected" && r.winner !== null) return { ...base, result: "ELECTED", winner: r.winner, votes: last?.tallies[r.winner] ?? 0 };
  return { ...base, result: r.status === "tie" ? "TIE" : "NO_MAJORITY", winner: null, votes: top };
}
