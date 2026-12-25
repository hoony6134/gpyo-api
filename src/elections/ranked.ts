// 순위 선택 문항: 설정의 검증·기본값, 선거 정의(ElectionJson)에 싣는 모양, 개표 결과.
// 탈락·이양 계산은 gpyo-crypto 의 rankedOutcome 이 한다 (PROTOCOL.md 8절).
import { contestShape, MAX_RANKED_CELLS, rankedOutcome, type ContestJson, type RankedOutcome } from "gpyo-crypto";
import { badRequest } from "../common/errors.js";

export const DENOMINATORS = ["continuing", "valid", "counted"] as const;
export const TIE_BREAKS = ["lookback", "stop"] as const;

export type RankedSettings = {
  /** 적을 수 있는 순위 수. 지금은 2 만 받는다 (학생회칙 제80조 5항의 1·2순위) */
  depth: number;
  /** 아무 순위도 적지 않는 표(기권)를 받을지 */
  allowBlank: boolean;
  /** 과반의 분모. continuing: 그 단계까지 기권 처리된 표를 뺀다 */
  denominator: (typeof DENOMINATORS)[number];
  /** 최저 득표 동률. stop: 선거관리 기구가 결정, lookback: 앞 단계 득표가 적은 후보부터 */
  tieBreak: (typeof TIE_BREAKS)[number];
};

/**
 * 보내지 않은 값에 쓰는 기본값 (DESIGN 8.1).
 * - 분모 continuing: "다음 순위가 없는 표는 그 단계에서 기권 처리"
 * - 동률 stop: "동률 시 선관위 결정". 회칙에 없는 규칙으로 탈락자를 정하지 않는다.
 * 선거관리 기구가 공고 전에 확정해야 하는 값이라, 확정할 때 선거 정의에 그대로 적어 공개한다.
 */
export const RANKED_DEFAULTS: RankedSettings = { depth: 2, allowBlank: false, denominator: "continuing", tieBreak: "stop" };

/** 순위 선택은 후보가 셋 이상일 때 쓴다 (학생회칙 제80조 5항, DESIGN 8.1) */
export const MIN_RANKED_OPTIONS = 3;
export const ABSTAIN_LABEL = "기권";

/** 투표함이 받는 표 문자열의 길이 상한 (gpyo-box 의 MAX_BALLOT_CHARS 와 같은 값) */
export const MAX_BALLOT_CHARS = 200_000;
/** 표 문자열의 길이. 값이 모두 16진 64자라 칸 수만으로 정해진다: 문항마다 410 × 칸 수 + 142, 전체에 5 를 더한다. */
export const ballotChars = (contests: ContestJson[]): number => 5 + contests.reduce((n, c) => n + 410 * contestShape(c).cells + 142, 0);

/** 표가 투표함의 길이 상한을 넘는 선거는 만들 수 없다 (넘으면 투표가 시작된 뒤에야 표가 거부된다). */
export function checkBallotSize(contests: ContestJson[]): void {
  if (ballotChars(contests) > MAX_BALLOT_CHARS) {
    throw badRequest("문항과 후보가 너무 많아 표 한 장이 투표함의 크기 상한을 넘습니다. 문항이나 후보를 줄여 주세요.", "BALLOT_TOO_LARGE");
  }
}

type RankedInput = Partial<Record<keyof RankedSettings, unknown>> | undefined | null;

/** 순위 선택 문항의 설정을 확인하고 기본값을 채운다. */
export function rankedSettings(input: RankedInput, labels: string[]): RankedSettings {
  const bad = (m: string) => badRequest(m, "INVALID_CONTEST");
  if (labels.length < MIN_RANKED_OPTIONS) throw bad(`순위 선택은 후보가 ${MIN_RANKED_OPTIONS}명 이상일 때 쓸 수 있습니다.`);
  if (labels.some((l) => l.trim() === ABSTAIN_LABEL)) {
    throw bad("순위 선택 문항에서는 기권을 후보로 넣지 않습니다. 기권을 받으려면 ranked.allowBlank 를 켜 주세요.");
  }
  const s: RankedSettings = {
    depth: (input?.depth ?? RANKED_DEFAULTS.depth) as number,
    allowBlank: (input?.allowBlank ?? RANKED_DEFAULTS.allowBlank) as boolean,
    denominator: (input?.denominator ?? RANKED_DEFAULTS.denominator) as RankedSettings["denominator"],
    tieBreak: (input?.tieBreak ?? RANKED_DEFAULTS.tieBreak) as RankedSettings["tieBreak"],
  };
  if (s.depth !== 2) throw bad("순위는 2순위까지만 받을 수 있습니다.");
  if (typeof s.allowBlank !== "boolean" || !DENOMINATORS.includes(s.denominator) || !TIE_BREAKS.includes(s.tieBreak)) throw bad("순위 선택 설정이 올바르지 않습니다.");
  try {
    contestShape({ options: labels, type: "ranked", depth: s.depth, allowBlank: s.allowBlank });
  } catch {
    throw bad(`순위 선택은 순위 조합이 ${MAX_RANKED_CELLS}개를 넘을 수 없습니다. 후보는 ${s.allowBlank ? 15 : 16}명까지 둘 수 있습니다.`);
  }
  return s;
}

/** 선거 정의에 싣는 문항. 단일 선택·찬반은 예전과 같은 모양이고, 순위 선택은 설정을 모두 적는다(공개되는 값). */
export function contestJson(c: { title: string; type: string; ranked: unknown; options: { label: string }[] }): ContestJson {
  const options = c.options.map((o) => o.label);
  if (c.type !== "RANKED") return { title: c.title, options };
  const s = rankedSettings(c.ranked as RankedInput, options);
  return { title: c.title, options, type: "ranked", depth: s.depth, allowBlank: s.allowBlank, denominator: s.denominator, tieBreak: s.tieBreak };
}

/** DB(jsonb)에서 읽은 문항을 정해진 키 순서로 다시 만든다. 없는 키는 만들지 않는다. */
export function orderedContest(c: ContestJson): ContestJson {
  const base = { title: c.title, options: [...c.options] };
  if (c.type === undefined) return base;
  return {
    ...base, type: c.type,
    ...(c.depth !== undefined ? { depth: c.depth } : {}),
    ...(c.allowBlank !== undefined ? { allowBlank: c.allowBlank } : {}),
    ...(c.denominator !== undefined ? { denominator: c.denominator } : {}),
    ...(c.tieBreak !== undefined ? { tieBreak: c.tieBreak } : {}),
  };
}

export const isRanked = (c: ContestJson): boolean => contestShape(c).ranked;

/** 순위 선택 문항의 개표 결과. `counts` 는 조합별 표 수이고 `tuples` 가 그 순서다. */
export type RankedResult = RankedOutcome & {
  /** 조합의 표준 순서. tuples[i] 가 counts[문항][i] 의 순위 조합이다 ([] 는 기권) */
  tuples: number[][];
  denominator: RankedSettings["denominator"];
  tieBreak: RankedSettings["tieBreak"];
  /** 선거관리 기구가 정한 탈락 순서(추첨 등). 없으면 null */
  order: number[] | null;
};

export type RankedContestOutcome = { title: string; type: "ranked"; total: number; leading: number[]; tie: boolean; margin: number; ranked: RankedResult };

/**
 * 조합별 표 수로 탈락·이양을 계산한다.
 * margin 은 "표 몇 장이 달라지면 결과가 바뀔 수 있는가"의 보수적인 값이다:
 * 각 단계에서 탈락한 후보와 그다음으로 적은 후보의 차, 마지막 단계에서 당선자가 과반을 넘긴 만큼 가운데 가장 작은 값.
 * 당선자가 정해지지 않았으면 0.
 */
export function rankedContestOutcome(c: ContestJson, counts: number[], order: number[] | null = null): RankedContestOutcome {
  const shape = contestShape(c);
  const out = rankedOutcome(c, counts, order ? { order } : {});
  let margin = 0;
  if (out.status === "elected") {
    const last = out.rounds[out.rounds.length - 1];
    margin = 2 * (last.tallies[out.winner!] ?? 0) - last.denominator;
    for (const r of out.rounds) {
      if (r.eliminated === null) continue;
      const low = r.tallies[r.eliminated]!;
      const others = r.tallies.filter((t, o): t is number => t !== null && o !== r.eliminated);
      margin = Math.min(margin, Math.min(...others) - low);
    }
  }
  return {
    title: c.title ?? "", type: "ranked", total: counts.reduce((a, b) => a + b, 0),
    leading: out.status === "elected" ? [out.winner!] : out.tied, tie: out.status === "tie", margin,
    ranked: { ...out, tuples: shape.tuples!, denominator: c.denominator ?? "continuing", tieBreak: c.tieBreak ?? "lookback", order },
  };
}
