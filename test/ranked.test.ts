import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type BoardJson, type ElectionJson, rankedOutcome, rankedTuples, verifyBoard } from "gpyo-crypto";
import { ballotChars, MAX_BALLOT_CHARS } from "../src/elections/ranked.js";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const candidates = (n: number) => Array.from({ length: n }, (_, i) => ({ label: `후보 ${i + 1}`, number: i + 1 }));
const ranked = (n: number, settings?: Record<string, unknown>) => ({ title: "회장단", type: "RANKED", options: candidates(n), ...(settings ? { ranked: settings } : {}) });

/** 선거인들이 투표권을 받아 적어 준 순위대로 표를 낸다 */
async function vote(ctx: Ctx, election: ElectionJson, ballots: unknown[][], from = 1) {
  for (const [i, choices] of ballots.entries()) {
    const got = await obtainToken(ctx, election, (await ctx.login(sid(from + i))).token);
    assert.equal(got.res.status, 200);
    ctx.box.cast(election.id, got.token, got.signature!, choices as never);
  }
}

describe("순위 선택 문항: 만들기와 설정", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  const body = (contests: unknown[]) => ({ token: org.orgAdmin.token, body: { contests } });

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, { count: 40, contests: [ranked(3)] });
  });
  after(() => ctx.close());

  it("보내지 않은 설정은 기본값으로 채워 보관한다", async () => {
    const admin = await ctx.call("GET", `/elections/${d.electionId}/admin`, { token: org.orgAdmin.token });
    assert.equal(admin.body.contests[0].type, "RANKED");
    assert.deepEqual(admin.body.contests[0].ranked, { depth: 2, allowBlank: false, denominator: "continuing", tieBreak: "stop" });
    const patched = await ctx.call("PATCH", `/elections/${d.electionId}`, body([ranked(4, { allowBlank: true, denominator: "valid", tieBreak: "lookback" }), { title: "회칙 개정", type: "YES_NO" }]));
    assert.equal(patched.status, 200);
    const after = await ctx.call("GET", `/elections/${d.electionId}/admin`, { token: org.orgAdmin.token });
    assert.deepEqual(after.body.contests[0].ranked, { depth: 2, allowBlank: true, denominator: "valid", tieBreak: "lookback" });
    assert.equal("ranked" in after.body.contests[1], false, "다른 유형의 문항에는 순위 설정이 없다");
  });

  it("잘못된 설정은 받지 않는다", async () => {
    const E = `/elections/${d.electionId}`;
    const code = async (contests: unknown[]) => { const r = await ctx.call("PATCH", E, body(contests)); return [r.status, r.body.code]; };
    assert.deepEqual(await code([ranked(2)]), [400, "INVALID_CONTEST"], "후보가 둘이면 순위 선택을 쓸 수 없다");
    assert.deepEqual(await code([{ ...ranked(3), options: [...candidates(3), { label: "기권" }] }]), [400, "INVALID_CONTEST"], "기권은 후보가 아니다");
    assert.deepEqual(await code([ranked(17)]), [400, "INVALID_CONTEST"], "조합이 256개를 넘는다 (17² = 289)");
    assert.deepEqual(await code([ranked(16, { allowBlank: true })]), [400, "INVALID_CONTEST"], "기권 칸까지 257개");
    assert.deepEqual(await code([ranked(16)]), [200, undefined], "후보 16명(256칸)까지는 된다");
    assert.deepEqual(await code([ranked(3, { depth: 3 })]), [400, "VALIDATION_FAILED"], "3순위까지는 받지 않는다");
    assert.deepEqual(await code([ranked(3, { depth: 1 })]), [400, "VALIDATION_FAILED"]);
    assert.deepEqual(await code([ranked(3, { denominator: "all" })]), [400, "VALIDATION_FAILED"]);
    assert.deepEqual(await code([ranked(3, { tieBreak: "coin" })]), [400, "VALIDATION_FAILED"]);
    assert.deepEqual(await code([ranked(3, { allowBlank: "yes" })]), [400, "VALIDATION_FAILED"]);
    assert.deepEqual(await code([ranked(3, { order: [0] })]), [400, "VALIDATION_FAILED"], "모르는 키");
    assert.deepEqual(await code([{ title: "하우스장", type: "SINGLE", options: candidates(3), ranked: { allowBlank: true } }]), [400, "INVALID_CONTEST"], "순위 설정은 순위 선택 문항에만");
    // 표 한 장이 투표함의 길이 상한을 넘는 선거
    assert.deepEqual(await code([ranked(16), ranked(16)]), [400, "BALLOT_TOO_LARGE"]);
    assert.deepEqual(await code(Array.from({ length: 10 }, () => ({ title: "문항", type: "SINGLE", options: Array.from({ length: 50 }, (_, i) => ({ label: `선택지 ${i}` })) }))), [400, "BALLOT_TOO_LARGE"], "단일 선택도 칸이 너무 많으면 같다");
    assert.ok(ballotChars([{ options: Array(16).fill("x"), type: "ranked" }, { options: Array(16).fill("x"), type: "ranked" }]) > MAX_BALLOT_CHARS);
    // 거부된 요청은 초안을 바꾸지 않는다
    const admin = await ctx.call("GET", `${E}/admin`, { token: org.orgAdmin.token });
    assert.equal(admin.body.contests.length, 1);
    assert.equal(admin.body.contests[0].options.length, 16);
  });
});

describe("순위 선택 선거: 확정 → 투표 → 개표 → 공표", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  const E = () => `/elections/${d.electionId}`;
  const tuples = rankedTuples(4, 2, true);
  const cell = (t: number[]) => tuples.findIndex((x) => x.join() === t.join());
  // [순위, 찬반]. 1순위: 후보1 4표, 후보2 3표, 후보3 3표, 후보4 1표, 기권 1표
  const ballots: [number[], number][] = [
    [[0, 1], 0], [[0, 2], 1], [[0], 0], [[0, 3], 0],
    [[1, 0], 1], [[1, 2], 0], [[1], 1],
    [[2, 1], 0], [[2, 1], 0], [[2, 3], 1],
    [[3, 1], 1],
    [[], 0],
  ];
  const truth = [tuples.map(() => 0), [0, 0]];
  for (const [t, yn] of ballots) { truth[0][cell(t)]++; truth[1][yn]++; }

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, {
      count: 40, opensInMs: -HOUR, rules: { revote: false, allowEarlyClose: true },
      contests: [ranked(4, { allowBlank: true }), { title: "회칙 개정", type: "YES_NO" }],
    });
  });
  after(() => ctx.close());

  it("확정하면 순위 설정이 선거 정의에 그대로 들어가 투표함에 등록된다", async () => {
    election = await freeze(ctx, org, d);
    assert.deepEqual(election.contests, [
      { title: "회장단", options: ["후보 1", "후보 2", "후보 3", "후보 4"], type: "ranked", depth: 2, allowBlank: true, denominator: "continuing", tieBreak: "stop" },
      { title: "회칙 개정", options: ["찬성", "반대"] },
    ]);
    const detail = await ctx.call("GET", E(), { token: (await ctx.login(sid(1))).token });
    assert.deepEqual(detail.body.election, election, "유권자가 받는 선거 정의도 같다");
    assert.deepEqual(Object.keys(detail.body.election.contests[0]), ["title", "options", "type", "depth", "allowBlank", "denominator", "tieBreak"]);
    assert.deepEqual(detail.body.contests.map((c: { type: string; ranked?: unknown }) => [c.type, c.ranked]), [
      ["RANKED", { depth: 2, allowBlank: true, denominator: "continuing", tieBreak: "stop" }], ["YES_NO", undefined],
    ]);
  });

  it("투표: 1·2순위, 1순위만, 기권", async () => {
    await vote(ctx, election, ballots);
    const admin = await ctx.call("GET", `${E()}/admin`, { token: org.orgAdmin.token });
    assert.deepEqual({ issued: admin.body.issued, ballots: admin.body.ballots }, { issued: 12, ballots: 12 });
    const turnout = await ctx.call("GET", `${E()}/admin`, { token: org.orgAdmin.token });
    assert.equal(turnout.body.electorate, 40);
  });

  it("개표: 조합별 표 수와 단계별 탈락·이양 결과를 저장한다", async () => {
    const t = org.orgAdmin.token;
    assert.equal((await ctx.call("POST", `${E()}/close`, { token: t })).status, 200);
    assert.equal((await ctx.call("GET", `${E()}/tally`, { token: t })).status, 404, "개표 전에는 미리 볼 결과가 없다");
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    const board = ctx.box.boards.get(d.electionId)!;
    assert.deepEqual(verifyBoard(board), truth);

    // 투표함이 조합 두 칸의 표 수를 바꿔 발표했다 (1순위 합은 같다)
    const lied = structuredClone(board);
    [lied.tally!.counts[0][cell([0, 1])], lied.tally!.counts[0][cell([0, 2])]] = [0, 2];
    ctx.box.boards.set(d.electionId, lied);
    assert.equal((await ctx.call("POST", `${E()}/tally`, { token: t })).body.code, "BOARD_INVALID");
    ctx.box.boards.set(d.electionId, board);

    const ok = await ctx.call("POST", `${E()}/tally`, { token: t });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { id: d.electionId, status: "TALLIED" });

    const pre = await ctx.call("GET", `${E()}/tally`, { token: t });
    assert.equal(pre.status, 200);
    assert.deepEqual(pre.body.counts, truth);
    assert.equal(pre.body.publishedAt, null);
    assert.equal((await ctx.call("GET", `${E()}/tally`, { token: (await ctx.login(sid(1))).token })).status, 403);
    assert.equal((await ctx.call("GET", `${E()}/result`)).status, 404, "공표 전에는 공개되지 않는다");
  });

  it("공표된 결과: 조합별 표 수, 단계, 탈락 후보, 기권 처리된 표, 당선자", async () => {
    assert.equal((await ctx.call("POST", `${E()}/publish`, { token: org.orgAdmin.token })).status, 200);
    const r = await ctx.call("GET", `${E()}/result`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.counts, truth);
    assert.deepEqual({ electorate: r.body.electorate, issued: r.body.issued, ballots: r.body.ballots }, { electorate: 40, issued: 12, ballots: 12 });
    const c = r.body.outcome.contests[0];
    assert.deepEqual({ title: c.title, type: c.type, total: c.total, leading: c.leading, tie: c.tie }, { title: "회장단", type: "ranked", total: 12, leading: [1], tie: false });
    assert.deepEqual(c.ranked.tuples, tuples);
    assert.deepEqual({ status: c.ranked.status, winner: c.ranked.winner, tied: c.ranked.tied, blank: c.ranked.blank, valid: c.ranked.valid }, { status: "elected", winner: 1, tied: [], blank: 1, valid: 11 });
    assert.deepEqual({ denominator: c.ranked.denominator, tieBreak: c.ranked.tieBreak, order: c.ranked.order }, { denominator: "continuing", tieBreak: "stop", order: null });
    // 1단계: 과반(6표) 없음 → 후보 4 탈락, 그 표는 2순위인 후보 2에게
    // 2단계: 후보 3 탈락 → 두 표는 후보 2에게, 한 표(2순위가 이미 탈락한 후보 4)는 기권 처리
    // 3단계: 후보 2가 6표로 남은 10표의 과반
    assert.deepEqual(c.ranked.rounds, [
      { tallies: [4, 3, 3, 1], exhausted: 0, denominator: 11, eliminated: 3 },
      { tallies: [4, 4, 3, null], exhausted: 0, denominator: 11, eliminated: 2 },
      { tallies: [4, 6, null, null], exhausted: 1, denominator: 10, eliminated: null },
    ]);
    // 탈락 차이 2(1단계), 1(2단계), 과반 초과 2 가운데 가장 작은 값
    assert.equal(c.margin, 1);
    // 누구나 공표된 조합별 표 수에서 같은 결과를 다시 계산할 수 있다
    const again = rankedOutcome(election.contests[0], r.body.counts[0]);
    assert.deepEqual(again.rounds, c.ranked.rounds);
    assert.equal(again.winner, 1);
    // 찬반 문항은 예전과 같은 모양이다
    assert.deepEqual(r.body.outcome.contests[1], { title: "회칙 개정", total: 12, leading: [0], tie: false, margin: 2 });
    const audit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "election.tally", resourceId: d.electionId } });
    assert.deepEqual((audit.detail as { counts: number[][] }).counts, truth);
  });
});

describe("순위 선택: 최저 득표 동률과 선거관리 기구의 결정", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  const E = () => `/elections/${d.electionId}`;

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, {
      count: 40, opensInMs: -HOUR, rules: { allowEarlyClose: true },
      contests: [ranked(3), { title: "회칙 개정", type: "YES_NO" }, { ...ranked(3), title: "부회장단" }],
    });
    election = await freeze(ctx, org, d);
    // 회장단: 후보1 2표, 후보2 1표, 후보3 1표 → 과반 없음, 최저 득표가 둘. 부회장단: 후보1이 1순위 과반
    await vote(ctx, election, [[[0, 1], 0, [0]], [[0, 2], 0, [0]], [[1, 0], 1, [0, 1]], [[2, 1], 0, [1]]]);
    await ctx.call("POST", `${E()}/close`, { token: org.orgAdmin.token });
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
  });
  after(() => ctx.close());

  it("개표 전에는 정할 수 없다", async () => {
    const r = await ctx.call("POST", `${E()}/tally/tie-break`, { token: org.orgAdmin.token, body: { contest: 0, order: [2] } });
    assert.deepEqual([r.status, r.body.code], [409, "NOT_TALLIED"]);
  });

  it("규칙으로 탈락자를 정하지 못하면 동률로 남긴다", async () => {
    assert.equal((await ctx.call("POST", `${E()}/tally`, { token: org.orgAdmin.token })).status, 200);
    const pre = await ctx.call("GET", `${E()}/tally`, { token: org.orgAdmin.token });
    const c = pre.body.outcome.contests[0];
    assert.deepEqual({ status: c.ranked.status, winner: c.ranked.winner, tied: c.ranked.tied, leading: c.leading, tie: c.tie, margin: c.margin },
      { status: "tie", winner: null, tied: [1, 2], leading: [1, 2], tie: true, margin: 0 });
    assert.deepEqual(c.ranked.rounds, [{ tallies: [2, 1, 1], exhausted: 0, denominator: 4, eliminated: null }]);
    assert.equal(pre.body.outcome.contests[2].ranked.status, "elected");
    // 판정(decisions)도 같은 결과를 한 줄로 적는다: 순위 선택은 탈락·이양 결과에서, 찬반은 가결 기준에서
    const ds = pre.body.outcome.decisions;
    assert.deepEqual([ds[0].rule, ds[0].result, ds[0].winner, ds[0].leading], ["RANKED", "TIE", null, [1, 2]]);
    assert.deepEqual([ds[1].rule, ds[1].result, ds[1].winner], ["MAJORITY_VALID", "PASSED", 0]);
    assert.deepEqual([ds[2].rule, ds[2].result, ds[2].winner, ds[2].votes, ds[2].needed], ["RANKED", "ELECTED", 0, 3, 3]);
  });

  it("선거관리 기구가 정한 탈락 순서를 넣으면 다시 계산하고, 순서는 결과와 함께 남는다", async () => {
    const t = org.orgAdmin.token;
    const post = (body: unknown, token = t) => ctx.call("POST", `${E()}/tally/tie-break`, { token, body });
    assert.equal((await post({ contest: 0, order: [2] }, (await ctx.login(sid(1))).token)).status, 403);
    assert.deepEqual([(await post({ contest: 1, order: [0] })).status, (await post({ contest: 1, order: [0] })).body.code], [400, "NOT_RANKED"]);
    assert.equal((await post({ contest: 9, order: [0] })).body.code, "NOT_RANKED");
    assert.equal((await post({ contest: 0, order: [3] })).body.code, "INVALID_ORDER");
    assert.equal((await post({ contest: 0, order: [1, 1] })).body.code, "VALIDATION_FAILED");
    assert.equal((await post({ contest: 0, order: [] })).body.code, "VALIDATION_FAILED");
    assert.deepEqual([(await post({ contest: 2, order: [0] })).status, (await post({ contest: 2, order: [0] })).body.code], [409, "NO_TIE"], "동률이 없는 문항에는 끼워 넣을 수 없다");

    // 동률과 상관없는 후보만 적으면 여전히 동률이다
    const still = await post({ contest: 0, order: [0] });
    assert.equal(still.status, 200);
    assert.equal(still.body.contest.ranked.status, "tie");

    // 후보 3을 먼저 탈락시키기로 했다 → 그 표의 2순위가 후보 2 → 후보1 2표, 후보2 2표 → 다시 동률
    const one = await post({ contest: 0, order: [2] });
    assert.deepEqual(one.body.contest.ranked.rounds, [
      { tallies: [2, 1, 1], exhausted: 0, denominator: 4, eliminated: 2, tie: "order" },
      { tallies: [2, 2, null], exhausted: 0, denominator: 4, eliminated: null },
    ]);
    assert.deepEqual([one.body.contest.ranked.status, one.body.contest.ranked.tied], ["tie", [0, 1]]);
    // 이어서 후보 1과 후보 2 가운데 후보 2를 탈락시키기로 했다 → 후보 1 당선
    const two = await post({ contest: 0, order: [2, 1] });
    assert.deepEqual([two.body.contest.ranked.status, two.body.contest.ranked.winner, two.body.contest.ranked.order], ["elected", 0, [2, 1]]);
    assert.deepEqual(two.body.contest.ranked.rounds.map((r: { eliminated: number | null; tie?: string }) => [r.eliminated, r.tie]), [[2, "order"], [1, "order"], [null, undefined]]);

    const logs = await ctx.prisma.auditLog.findMany({ where: { action: "election.tally.tiebreak", resourceId: d.electionId }, orderBy: { seq: "asc" } });
    assert.equal(logs.length, 3);
    assert.deepEqual(logs.at(-1)!.detail, { contest: 0, order: [2, 1], status: "elected", winner: 0, tied: [] });
  });

  it("공표한 뒤에는 바꿀 수 없고, 결과에서 같은 순서로 다시 계산된다", async () => {
    assert.equal((await ctx.call("POST", `${E()}/publish`, { token: org.orgAdmin.token })).status, 200);
    const late = await ctx.call("POST", `${E()}/tally/tie-break`, { token: org.orgAdmin.token, body: { contest: 0, order: [1] } });
    assert.deepEqual([late.status, late.body.code], [409, "ALREADY_PUBLISHED"]);
    const r = await ctx.call("GET", `${E()}/result`);
    const c = r.body.outcome.contests[0];
    assert.deepEqual([c.ranked.status, c.ranked.winner, c.ranked.order, c.leading, c.tie], ["elected", 0, [2, 1], [0], false]);
    // 선거관리 기구의 결정이 들어간 뒤의 판정
    const dec = r.body.outcome.decisions[0];
    assert.deepEqual([dec.rule, dec.result, dec.winner, dec.leading], ["RANKED", "ELECTED", 0, [0]]);
    const again = rankedOutcome(election.contests[0], r.body.counts[0], { order: c.ranked.order });
    assert.deepEqual(again.rounds, c.ranked.rounds);
  });
});

describe("개표를 여러 요청에 나눠서 하기", () => {
  let ctx: Ctx;
  let org: Org;
  const tallyOnce = (id: string) => ctx.call("POST", `/elections/${id}/tally`, { token: org.orgAdmin.token });

  before(async () => {
    // 한 요청에 기록 하나만 검증하고 멈추게 한다
    ctx = await startApp({ env: { TALLY_BUDGET_MS: "0" } });
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  async function closedElection(revote: boolean) {
    const d = await setupDraft(ctx, org, { count: 40, opensInMs: -HOUR, rules: { revote, allowEarlyClose: true }, contests: [ranked(3), { title: "회칙 개정", type: "YES_NO" }] });
    const election = await freeze(ctx, org, d);
    const tokens: Awaited<ReturnType<typeof obtainToken>>[] = [];
    for (const n of [1, 2, 3, 4]) tokens.push(await obtainToken(ctx, election, (await ctx.login(sid(n))).token));
    const cast = (i: number, choices: unknown[], revision = 0) => ctx.box.cast(d.electionId, tokens[i].token, tokens[i].signature!, choices as never, revision);
    cast(0, [[0, 1], 0]);
    cast(1, [[1], 1]);
    if (revote) cast(0, [[2, 0], 1], 1); // 고쳐 낸 표: 앞의 표는 집계에서 빠진다
    cast(2, [[1, 2], 0]);
    cast(3, [[2], 0]);
    if (revote) cast(1, [[0], 0], 1);
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token })).status, 200);
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    return { d, board: ctx.box.boards.get(d.electionId)! };
  }

  it("끝나지 않으면 202 와 진행 상황을 주고, 다시 부르면 이어서 한다", async () => {
    const { d, board } = await closedElection(true);
    const total = board.entries.length;
    assert.equal(total, 6);
    for (let n = 1; n < total; n++) {
      const r = await tallyOnce(d.electionId);
      assert.equal(r.status, 202);
      assert.deepEqual(r.body, { id: d.electionId, status: "CLOSED", verifying: { verified: n, total } });
      const row = await ctx.prisma.tallyProgress.findUniqueOrThrow({ where: { electionId: d.electionId } });
      assert.deepEqual({ entries: row.entries, verified: row.verified, headHash: row.headHash }, { entries: total, verified: n, headHash: board.entries.at(-1)!.chainHash });
      assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "FROZEN");
    }
    const done = await tallyOnce(d.electionId);
    assert.equal(done.status, 200);
    assert.deepEqual(done.body, { id: d.electionId, status: "TALLIED" });
    assert.equal(await ctx.prisma.tallyProgress.count({ where: { electionId: d.electionId } }), 0, "끝나면 중간 상태를 지운다");
    const pre = await ctx.call("GET", `/elections/${d.electionId}/tally`, { token: org.orgAdmin.token });
    assert.deepEqual(pre.body.counts, verifyBoard(board), "한 번에 검증한 결과와 같다");
    assert.equal(pre.body.ballots, 4);
    assert.equal((await tallyOnce(d.electionId)).body.code, "ALREADY_TALLIED");
  });

  it("중간에 게시판의 앞부분이 바뀌면 처음부터 다시 검증한다", async () => {
    const { d, board } = await closedElection(false);
    assert.deepEqual((await tallyOnce(d.electionId)).body.verifying, { verified: 1, total: 4 });
    assert.deepEqual((await tallyOnce(d.electionId)).body.verifying, { verified: 2, total: 4 });
    // 이미 검증한 첫 기록의 서명을 지웠다. 체인(토큰·revision·검증 코드)은 그대로라 기록 수와 끝 값은 같다.
    const forged: BoardJson = structuredClone(board);
    forged.entries[0].signature = "00".repeat(256);
    ctx.box.boards.set(d.electionId, forged);
    const r = await tallyOnce(d.electionId);
    assert.deepEqual([r.status, r.body.code], [422, "BOARD_INVALID"], "앞에서 통과한 것으로 치지 않는다");
    assert.equal(await ctx.prisma.tallyProgress.count({ where: { electionId: d.electionId } }), 0);
    const failed = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "election.tally.failed", resourceId: d.electionId } });
    assert.match(String((failed.detail as { detail: string }).detail), /기록 0: 투표권 서명/);

    // 원래 게시판으로 돌아오면 처음부터 다시 해서 끝낸다
    ctx.box.boards.set(d.electionId, board);
    assert.deepEqual((await tallyOnce(d.electionId)).body.verifying, { verified: 1, total: 4 });
    for (let n = 2; n < 4; n++) assert.deepEqual((await tallyOnce(d.electionId)).body.verifying, { verified: n, total: 4 });
    assert.equal((await tallyOnce(d.electionId)).status, 200);
  });

  it("뒷부분의 표가 틀리면 거기까지 가서 거부한다", async () => {
    const { d, board } = await closedElection(false);
    const bad: BoardJson = structuredClone(board);
    const v = JSON.parse(bad.entries[2].ballot);
    [v[1][0][0][0], v[1][0][0][1]] = [v[1][0][0][1], v[1][0][0][0]]; // 두 칸의 암호문을 맞바꾼다
    bad.entries[2].ballot = JSON.stringify(v);
    ctx.box.boards.set(d.electionId, bad);
    assert.equal((await tallyOnce(d.electionId)).status, 202);
    assert.equal((await tallyOnce(d.electionId)).status, 202);
    const r = await tallyOnce(d.electionId);
    assert.deepEqual([r.status, r.body.code], [422, "BOARD_INVALID"]);
    assert.equal(await ctx.prisma.tallyResult.count({ where: { electionId: d.electionId } }), 0);
  });

  it("표가 한 장도 없는 선거는 한 번에 끝난다", async () => {
    const d = await setupDraft(ctx, org, { count: 40, opensInMs: -HOUR, rules: { allowEarlyClose: true }, contests: [ranked(3)] });
    await freeze(ctx, org, d);
    await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token });
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    const r = await tallyOnce(d.electionId);
    assert.equal(r.status, 200);
    const pre = await ctx.call("GET", `/elections/${d.electionId}/tally`, { token: org.orgAdmin.token });
    assert.deepEqual(pre.body.counts, [Array(9).fill(0)]);
    assert.deepEqual([pre.body.outcome.contests[0].ranked.status, pre.body.outcome.contests[0].margin], ["no-majority", 0]);
  });
});
