import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { blindedFor, type Ctx, freeze, member, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("기명투표", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  /** 투표 중인 기명투표 (선거인 4명, 개표 위원 없음) */
  const open = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 0, opensInMs: -HOUR, durationMs: 10 * HOUR, ballotType: "OPEN", ...o });
    const r = await ctx.call("POST", `/elections/${d.electionId}/freeze`, { token: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return { d, E: `/elections/${d.electionId}` };
  };
  const end = async (id: string) => ctx.clock.set(new Date((await ctx.prisma.election.findUniqueOrThrow({ where: { id } })).closesAt.getTime() + 1000));
  const voter = (n: number) => ctx.login(sid(n));

  it("확정: 개표 위원도 발급 키도 투표함도 쓰지 않는다", async () => {
    const { d, E } = await open();
    assert.equal(ctx.box.registered.has(d.electionId), false);
    assert.equal(await ctx.prisma.issuerKey.count({ where: { electionId: d.electionId } }), 0);
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.deepEqual({ status: e.status, json: e.electionJson, hash: typeof e.rosterHash }, { status: "FROZEN", json: null, hash: "string" });
    const detail = await ctx.call("GET", E, { token: (await voter(1)).token });
    assert.deepEqual({ ballotType: detail.body.ballotType, election: detail.body.election, status: detail.body.status, contests: detail.body.contests.length },
      { ballotType: "OPEN", election: null, status: "OPEN", contests: 2 });
    const admin = await ctx.call("GET", `${E}/admin`, { token: t });
    assert.deepEqual({ ballotType: admin.body.ballotType, electorate: admin.body.electorate, ballots: admin.body.ballots, boxBallots: admin.body.boxBallots, trustees: admin.body.trustees },
      { ballotType: "OPEN", electorate: 4, ballots: 0, boxBallots: null, trustees: [] });
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.freeze" } });
    assert.equal((log.detail as { ballotType: string }).ballotType, "OPEN");
  });

  it("표를 낸다: 선거인만, 투표 중에만, 문항마다 하나씩. 기록에는 선택이 남지 않는다", async () => {
    const { d, E } = await open();
    const v1 = await voter(1);
    assert.deepEqual((await ctx.call("GET", `${E}/open-ballot/me`, { token: v1.token })).body, { choices: null, castAt: null });
    assert.equal((await ctx.call("POST", `${E}/open-ballot`, { body: { choices: [0, 0] } })).status, 401);
    assert.equal((await ctx.call("POST", `${E}/open-ballot`, { token: (await voter(50)).token, body: { choices: [0, 0] } })).body.code, "NOT_ELIGIBLE");
    for (const bad of [[0], [0, 0, 0], [3, 0], [0, 2], [-1, 0], [0.5, 0], "x"]) {
      assert.equal((await ctx.call("POST", `${E}/open-ballot`, { token: v1.token, body: { choices: bad } })).status, 400, JSON.stringify(bad));
    }
    const ok = await ctx.call("POST", `${E}/open-ballot`, { token: v1.token, body: { choices: [1, 0] } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.choices, [1, 0]);
    assert.deepEqual((await ctx.call("GET", `${E}/open-ballot/me`, { token: v1.token })).body.choices, [1, 0]);
    // 재투표를 허용하지 않은 선거: 두 번째는 받지 않는다
    const again = await ctx.call("POST", `${E}/open-ballot`, { token: v1.token, body: { choices: [0, 0] } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "ALREADY_VOTED");
    assert.deepEqual((await ctx.prisma.openBallot.findFirstOrThrow({ where: { electionId: d.electionId, userId: v1.id } })).choices, [1, 0]);

    // 투표율은 비밀투표와 같은 방식으로 센다
    const entry = await ctx.prisma.electorateEntry.findFirstOrThrow({ where: { electionId: d.electionId, studentId: sid(1) } });
    assert.ok(entry.tokenIssuedAt);
    assert.deepEqual((({ issued, ballots }) => ({ issued, ballots }))((await ctx.call("GET", `${E}/admin`, { token: t })).body), { issued: 1, ballots: 1 });
    assert.ok((await ctx.call("GET", E, { token: v1.token })).body.me.tokenIssuedAt);
    // 목록에서도 기명투표인지와 투표했는지를 알 수 있다
    const listed = (await ctx.call("GET", "/elections", { token: v1.token })).body.find((x: { id: string }) => x.id === d.electionId);
    assert.equal(listed.ballotType, "OPEN");
    assert.ok(listed.tokenIssuedAt);

    // 감사 로그에는 누가 무엇을 골랐는지 없다
    const log = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "openballot.cast" } });
    assert.deepEqual(log.map((x) => [x.actorId, x.detail]), [[null, null]]);

    // 익명 투표권은 발급하지 않는다
    const tok = await ctx.call("POST", `${E}/token`, { token: (await voter(2)).token, body: { blinded: "ab".repeat(256) } });
    assert.equal(tok.status, 400);
    assert.equal(tok.body.code, "OPEN_BALLOT");

    await end(d.electionId);
    assert.equal((await ctx.call("POST", `${E}/open-ballot`, { token: (await voter(2)).token, body: { choices: [0, 0] } })).body.code, "ELECTION_NOT_OPEN");
    ctx.clock.set(new Date());
  });

  it("재투표를 허용한 선거: 다시 내면 마지막 선택만 남고 투표자 수는 그대로다", async () => {
    const { d, E } = await open({ rules: { revote: true } });
    const v = await voter(1);
    await ctx.call("POST", `${E}/open-ballot`, { token: v.token, body: { choices: [0, 0] } });
    const re = await ctx.call("POST", `${E}/open-ballot`, { token: v.token, body: { choices: [1, 1] } });
    assert.equal(re.status, 200);
    assert.equal(await ctx.prisma.openBallot.count({ where: { electionId: d.electionId } }), 1);
    assert.deepEqual((await ctx.call("GET", `${E}/open-ballot/me`, { token: v.token })).body.choices, [1, 1]);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.issued, 1);
    assert.deepEqual((await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: { startsWith: "openballot." } }, orderBy: { seq: "asc" } })).map((x) => x.action),
      ["openballot.cast", "openballot.recast"]);
  });

  it("개표: 낸 표를 그대로 세고, 제외된 선거인의 표는 뺀다. 누가 무엇을 골랐는지는 개표 뒤 권한자만 본다", async () => {
    const { d, E } = await open({ members: [1, 2, 3, 4].map((n) => ({ studentId: sid(n), name: `선거인${n}` })) });
    const picks: Record<number, number[]> = { 1: [0, 0], 2: [0, 1], 3: [1, 0], 4: [0, 0] };
    for (const [n, choices] of Object.entries(picks)) {
      assert.equal((await ctx.call("POST", `${E}/open-ballot`, { token: (await voter(Number(n))).token, body: { choices } })).status, 200);
    }
    // 투표한 뒤 선거권이 없는 것으로 확인된 사람
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(4), reason: "선거권 없음" } })).body.hadVoted, true);

    // 개표 전에는 관리자도 선택을 볼 수 없다
    const early = await ctx.call("GET", `${E}/open-ballots`, { token: t });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "NOT_TALLIED");
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.code, "ELECTION_NOT_CLOSED");
    await end(d.electionId);
    assert.equal((await ctx.call("GET", `${E}/open-ballots`, { token: t })).body.code, "NOT_TALLIED");

    const tally = await ctx.call("POST", `${E}/tally`, { token: t });
    assert.equal(tally.status, 200);
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.code, "ALREADY_TALLIED");
    const stored = await ctx.call("GET", `${E}/tally`, { token: t });
    assert.deepEqual(stored.body.counts, [[2, 1, 0], [2, 1]]);
    assert.deepEqual({ type: stored.body.ballotType, electorate: stored.body.electorate, issued: stored.body.issued, ballots: stored.body.ballots }, { type: "OPEN", electorate: 4, issued: 4, ballots: 3 });
    assert.deepEqual(stored.body.outcome.decisions.map((x: { result: string; winner: number | null }) => [x.result, x.winner]), [["ELECTED", 0], ["PASSED", 0]]);
    assert.match(stored.body.boardHeadHash, /^[0-9a-f]{64}$/);

    // 권한: 선거인·참관인·감사는 볼 수 없고, 선거 관리자는 본다
    const observer = await member(ctx, org, 720, "OBSERVER");
    const auditor = await member(ctx, org, 721, "AUDITOR");
    for (const who of [await voter(1), observer, auditor]) assert.equal((await ctx.call("GET", `${E}/open-ballots`, { token: who.token })).status, 403);
    const list = await ctx.call("GET", `${E}/open-ballots`, { token: t });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.ballots, [
      { studentId: sid(1), name: "선거인1", category: null, choices: [0, 0], excluded: false },
      { studentId: sid(2), name: "선거인2", category: null, choices: [0, 1], excluded: false },
      { studentId: sid(3), name: "선거인3", category: null, choices: [1, 0], excluded: false },
      { studentId: sid(4), name: "선거인4", category: null, choices: [0, 0], excluded: true },
    ]);
    assert.deepEqual(list.body.contests.map((c: { title: string }) => c.title), ["하우스장", "회칙 개정"]);
    const views = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "openballot.view" } });
    assert.deepEqual(views.map((x) => [x.actorId, x.detail]), [[org.orgAdmin.id, { count: 4 }]]);

    // 공표된 결과에는 득표만 있고 개인별 선택은 없다
    await ctx.call("POST", `${E}/publish`, { token: t });
    const pub = await ctx.call("GET", `${E}/result`);
    assert.deepEqual({ status: pub.body.status, type: pub.body.ballotType, counts: pub.body.counts }, { status: "PUBLISHED", type: "OPEN", counts: [[2, 1, 0], [2, 1]] });
    assert.ok(!JSON.stringify(pub.body).includes(sid(1)));
    ctx.clock.set(new Date());
  });

  it("개표 기준에 못 미치면 개표하지 않고, 미개표로 끝나면 선택은 끝내 드러나지 않는다", async () => {
    const { d, E } = await open({ rules: { revote: false, quorum: { enabled: true, turnoutPct: 50 } } });
    await ctx.call("POST", `${E}/open-ballot`, { token: (await voter(1)).token, body: { choices: [0, 0] } });
    await end(d.electionId);
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.code, "QUORUM_NOT_MET");
    assert.equal((await ctx.call("POST", `${E}/tally/release`, { token: t })).body.code, "QUORUM_NOT_MET");
    const done = await ctx.call("POST", `${E}/close-unopened`, { token: t, body: { reason: "개표 기준 미달" } });
    assert.equal(done.body.status, "CLOSED_UNOPENED");
    assert.ok(!ctx.box.sealed.includes(d.electionId), "투표함을 쓰지 않는 선거");
    assert.equal((await ctx.call("GET", `${E}/open-ballots`, { token: t })).body.code, "NOT_TALLIED");
    assert.equal((await ctx.call("GET", `${E}/result`)).body.counts, null);
    ctx.clock.set(new Date());
  });

  it("비밀투표에는 기명 경로가 없다: 표를 받지도, 기록을 보여 주지도 않는다", async () => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 1, opensInMs: -HOUR, durationMs: 10 * HOUR });
    const election = await freeze(ctx, org, d);
    const E = `/elections/${d.electionId}`;
    const v = await voter(1);
    const r = await ctx.call("POST", `${E}/open-ballot`, { token: v.token, body: { choices: [0, 0] } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "NOT_OPEN_BALLOT");
    assert.equal(await ctx.prisma.openBallot.count({ where: { electionId: d.electionId } }), 0);
    assert.equal((await ctx.call("GET", `${E}/open-ballots`, { token: t })).body.code, "NOT_OPEN_BALLOT");
    // 비밀투표의 발급은 그대로다
    assert.equal((await ctx.call("POST", `${E}/token`, { token: v.token, body: { blinded: blindedFor(election) } })).status, 200);
    assert.equal((await ctx.call("GET", E, { token: v.token })).body.ballotType, "SECRET");
  });

  it("초안에서 투표 방식을 바꿀 수 있고, 확정 뒤에는 바꿀 수 없다", async () => {
    const d = await setupDraft(ctx, org, { trustees: 0 });
    const E = `/elections/${d.electionId}`;
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).body.code, "NO_TRUSTEES");
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { ballotType: "OPEN" } })).status, 200);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.ballotType, "OPEN");
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { ballotType: "SECRET" } })).body.code, "ELECTION_NOT_DRAFT");
  });

  it("순위 선택 문항은 기명투표로 확정할 수 없다", async () => {
    const options = [1, 2, 3].map((n) => ({ label: `후보 ${n}`, number: n }));
    const d = await setupDraft(ctx, org, { trustees: 0, ballotType: "OPEN", contests: [{ title: "회장단", type: "RANKED", options }] });
    const E = `/elections/${d.electionId}`;
    const r = await ctx.call("POST", `${E}/freeze`, { token: t });
    assert.deepEqual([r.status, r.body.code], [422, "NOT_SUPPORTED"]);
    // 순위 선택의 당선 기준은 순위 설정으로만 정한다
    const bad = await ctx.call("PATCH", E, { token: t, body: { contests: [{ title: "회장단", type: "RANKED", options, winRule: { kind: "PLURALITY" } }] } });
    assert.deepEqual([bad.status, bad.body.code], [400, "INVALID_WIN_RULE"]);
    // 문항을 바꾸면 확정된다
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { contests: [{ title: "회장단", type: "SINGLE", options }] } })).status, 200);
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
  });
});
