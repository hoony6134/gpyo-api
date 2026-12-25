import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ContestSpec, decideContest, isAbstainOption, rankedDecision, winRuleOf } from "../src/elections/outcome.js";
import { approvalsBeyondProposer, approversOf, extensionRuleOf, quorumOf } from "../src/elections/status.js";

const yesNo = (winRule: unknown = null, abstain = false): ContestSpec => ({
  title: "회칙 개정", type: "YES_NO", winRule,
  options: [{ label: "찬성", abstain: false }, { label: "반대", abstain: false }, ...(abstain ? [{ label: "기권", abstain: true }] : [])],
});
const single = (n: number, winRule: unknown = null, abstain = false): ContestSpec => ({
  title: "하우스장", type: "SINGLE", winRule,
  options: [...Array.from({ length: n }, (_, i) => ({ label: `기호 ${i + 1}`, abstain: false })), ...(abstain ? [{ label: "기권", abstain: true }] : [])],
});
const pick = (d: ReturnType<typeof decideContest>) => ({ result: d.result, winner: d.winner, needed: d.needed });

describe("당선·가결 판정", () => {
  it("기본 기준: 단일 선택은 최다 득표, 찬반은 유효 투표 과반", () => {
    assert.deepEqual(winRuleOf("SINGLE", null), { kind: "PLURALITY", subject: "MOTION" });
    assert.deepEqual(winRuleOf("YES_NO", undefined), { kind: "MAJORITY_VALID", subject: "MOTION" });
    assert.deepEqual(winRuleOf("YES_NO", { kind: "PLURALITY", subject: "CANDIDATE" }), { kind: "MAJORITY_VALID", subject: "CANDIDATE" });
    assert.deepEqual(winRuleOf("SINGLE", { kind: "뭔가" }), { kind: "PLURALITY", subject: "MOTION" });
  });

  it("찬반: 과반은 절반 초과다. 동수는 부결", () => {
    assert.deepEqual(pick(decideContest(yesNo(), [3, 2], 10)), { result: "PASSED", winner: 0, needed: 3 });
    assert.deepEqual(pick(decideContest(yesNo(), [2, 2], 10)), { result: "REJECTED", winner: null, needed: 3 });
    assert.deepEqual(pick(decideContest(yesNo(), [1, 3], 10)), { result: "REJECTED", winner: null, needed: 3 });
    assert.deepEqual(pick(decideContest(yesNo(), [1, 0], 10)), { result: "PASSED", winner: 0, needed: 1 });
  });

  it("표가 없으면 판정하지 않는다", () => {
    assert.deepEqual(pick(decideContest(yesNo(), [0, 0], 10)), { result: "NO_VOTES", winner: null, needed: 1 });
    assert.deepEqual(pick(decideContest(yesNo(), [], 10)), { result: "NO_VOTES", winner: null, needed: 1 });
    assert.deepEqual(pick(decideContest(single(2), [0, 0], 10)), { result: "NO_VOTES", winner: null, needed: null });
    // 기권만 들어온 단일 선택: 후보가 얻은 표가 없다
    assert.equal(decideContest(single(2, null, true), [0, 0, 4], 10).result, "NO_VOTES");
    // 기권만 들어온 찬반: 표는 있었으나 찬성이 없으니 부결
    assert.equal(decideContest(yesNo(null, true), [0, 0, 4], 10).result, "REJECTED");
  });

  it("기권은 투표 참여에는 세고 유효 투표에는 세지 않는다", () => {
    // 찬성 3, 반대 2, 기권 5 → 유효 5 의 과반 3 을 채워 가결
    const valid = decideContest(yesNo({ kind: "MAJORITY_VALID" }, true), [3, 2, 5], 20);
    assert.deepEqual({ r: valid.result, cast: valid.cast, valid: valid.valid, abstain: valid.abstain, den: valid.denominator, needed: valid.needed },
      { r: "PASSED", cast: 10, valid: 5, abstain: 5, den: 5, needed: 3 });
    // 같은 표를 "투표 참여자 과반"으로 보면 10 의 과반 6 에 못 미쳐 부결
    const cast = decideContest(yesNo({ kind: "MAJORITY_CAST" }, true), [3, 2, 5], 20);
    assert.deepEqual({ r: cast.result, den: cast.denominator, needed: cast.needed }, { r: "REJECTED", den: 10, needed: 6 });
    // "전체 선거인 과반"은 20 의 과반 11
    const all = decideContest(yesNo({ kind: "MAJORITY_ELECTORATE" }, true), [10, 0, 0], 20);
    assert.deepEqual({ r: all.result, den: all.denominator, needed: all.needed }, { r: "REJECTED", den: 20, needed: 11 });
    assert.equal(decideContest(yesNo({ kind: "MAJORITY_ELECTORATE" }), [11, 0], 20).result, "PASSED");
  });

  it("3분의 2 는 '이상'이다", () => {
    const rule = { kind: "TWO_THIRDS_VALID" };
    assert.deepEqual(pick(decideContest(yesNo(rule), [6, 3], 20)), { result: "PASSED", winner: 0, needed: 6 });
    assert.deepEqual(pick(decideContest(yesNo(rule), [5, 3], 20)), { result: "REJECTED", winner: null, needed: 6 });
    assert.deepEqual(pick(decideContest(yesNo(rule), [7, 3], 20)), { result: "PASSED", winner: 0, needed: 7 });
    assert.equal(decideContest(yesNo(rule), [6, 4], 20).result, "REJECTED");
  });

  it("단일 선택: 최다 득표자가 당선되고, 동률은 동률로 알린다", () => {
    const won = decideContest(single(3), [4, 5, 1], 20);
    assert.deepEqual({ r: won.result, w: won.winner, leading: won.leading, votes: won.votes }, { r: "ELECTED", w: 1, leading: [1], votes: 5 });
    const tie = decideContest(single(3), [4, 4, 1], 20);
    assert.deepEqual({ r: tie.result, w: tie.winner, leading: tie.leading }, { r: "TIE", w: null, leading: [0, 1] });
    // 기권이 가장 많아도 당선자는 후보 가운데서 정한다
    const abst = decideContest(single(2, null, true), [3, 2, 9], 20);
    assert.deepEqual({ r: abst.result, w: abst.winner, valid: abst.valid }, { r: "ELECTED", w: 0, valid: 5 });
  });

  it("단일 선택에 과반 기준을 붙이면 최다 득표여도 과반이 아니면 당선이 아니다", () => {
    const rule = { kind: "MAJORITY_VALID" };
    assert.deepEqual(pick(decideContest(single(3, rule), [4, 3, 3], 20)), { result: "NO_MAJORITY", winner: null, needed: 6 });
    assert.deepEqual(pick(decideContest(single(3, rule), [6, 3, 1], 20)), { result: "ELECTED", winner: 0, needed: 6 });
    assert.equal(decideContest(single(2, rule), [5, 5], 20).result, "TIE");
  });

  it("단독 후보의 찬반은 subject 로 당선·낙선임을 알린다", () => {
    const d = decideContest(yesNo({ kind: "MAJORITY_CAST", subject: "CANDIDATE" }, true), [6, 2, 2], 20);
    assert.deepEqual({ subject: d.subject, result: d.result }, { subject: "CANDIDATE", result: "PASSED" });
  });

  it("기권 선택지: detail.abstain 이거나, 기권을 둔 선거에서 기호 없는 '기권'", () => {
    assert.equal(isAbstainOption({ label: "기권", number: null, detail: null }, { abstain: true }), true);
    assert.equal(isAbstainOption({ label: "기권", number: null, detail: null }, {}), false);
    assert.equal(isAbstainOption({ label: "기권", number: 3, detail: null }, { abstain: true }), false);
    assert.equal(isAbstainOption({ label: "무효", number: null, detail: { abstain: true } }, {}), true);
  });
});

describe("순위 선택 문항의 판정", () => {
  const round = (tallies: (number | null)[], denominator: number) => ({ tallies, denominator });

  it("당선: 마지막 단계의 득표와 과반 기준을 적는다", () => {
    const d = rankedDecision({ status: "elected", winner: 1, tied: [], blank: 1, valid: 11, rounds: [round([4, 3, 3, 1], 11), round([4, 4, 3, null], 11), round([4, 6, null, null], 10)] }, 12);
    assert.deepEqual(d, {
      rule: "RANKED", subject: "CANDIDATE", cast: 12, valid: 11, abstain: 1, denominator: 10, needed: 6, leading: [1], result: "ELECTED", winner: 1, votes: 6,
    });
  });

  it("최저 득표 동률로 멈추면 TIE 이고 당선자는 없다", () => {
    const d = rankedDecision({ status: "tie", winner: null, tied: [1, 2], blank: 0, valid: 4, rounds: [round([2, 1, 1], 4)] }, 4);
    assert.deepEqual([d.result, d.winner, d.leading, d.votes, d.needed], ["TIE", null, [1, 2], 2, 3]);
  });

  it("끝까지 과반이 없으면 NO_MAJORITY, 유효표가 없으면 NO_VOTES", () => {
    const none = rankedDecision({ status: "no-majority", winner: null, tied: [], blank: 0, valid: 4, rounds: [round([2, 2, null], 4)] }, 4);
    assert.deepEqual([none.result, none.winner, none.leading], ["NO_MAJORITY", null, [0, 1]]);
    const empty = rankedDecision({ status: "no-majority", winner: null, tied: [], blank: 3, valid: 0, rounds: [] }, 3);
    assert.deepEqual([empty.result, empty.winner, empty.leading, empty.abstain, empty.denominator], ["NO_VOTES", null, [], 3, null]);
  });
});

describe("개표 기준·연장·승인자 수 설정", () => {
  it("개표 기준: 딱 맞으면 충족, strict 면 초과여야 한다", () => {
    const rules = { quorum: { enabled: true, turnoutPct: 50 } };
    assert.deepEqual(quorumOf(rules, 10, 5), { quorumPct: 50, quorumMet: true });
    assert.deepEqual(quorumOf(rules, 10, 4), { quorumPct: 50, quorumMet: false });
    assert.deepEqual(quorumOf({ quorum: { enabled: true, turnoutPct: 50, strict: true } }, 10, 5), { quorumPct: 50, quorumMet: false });
    assert.deepEqual(quorumOf(rules, 3, 1), { quorumPct: 50, quorumMet: false }); // 33.3%
    assert.deepEqual(quorumOf(rules, 3, 2), { quorumPct: 50, quorumMet: true });
    assert.deepEqual(quorumOf(rules, 0, 0), { quorumPct: 50, quorumMet: false });
    assert.deepEqual(quorumOf({}, 10, 0), { quorumPct: null, quorumMet: null });
  });

  it("연장 설정: 꺼져 있으면 null, 횟수는 기본 1", () => {
    assert.equal(extensionRuleOf({}), null);
    assert.equal(extensionRuleOf({ extension: { enabled: false, max: 3 } }), null);
    assert.deepEqual(extensionRuleOf({ extension: { enabled: true } }), { max: 1, maxMinutes: null });
    assert.deepEqual(extensionRuleOf({ extension: { enabled: true, max: 2, maxMinutes: 90 } }), { max: 2, maxMinutes: 90 });
    assert.deepEqual(extensionRuleOf({ extension: { enabled: true, max: 0 } }), { max: 1, maxMinutes: null });
  });

  it("승인자 수: 설정이 없으면 1, 발의자는 기본으로 세지 않는다", () => {
    assert.equal(approversOf({}, "EXTEND"), 1);
    assert.equal(approversOf(null, "EXTEND"), 1);
    assert.equal(approversOf({ EXTEND: 2 }, "EXTEND"), 2);
    assert.equal(approvalsBeyondProposer({}, "EXTEND"), 0);
    assert.equal(approvalsBeyondProposer({ EXTEND: 1 }, "EXTEND"), 0);
    assert.equal(approvalsBeyondProposer({ EXTEND: 2 }, "EXTEND"), 2);
    assert.equal(approvalsBeyondProposer({ EXTEND: 2, countProposer: true }, "EXTEND"), 1);
    assert.equal(approvalsBeyondProposer({ EXTEND: 3, countProposer: true }, "CANCEL"), 0);
  });
});
