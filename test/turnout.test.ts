import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ElectionJson } from "gpyo-crypto";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("투표율 페이지", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  /** 이미 투표 중인 선거를 만든다 */
  const open = async (o: Parameters<typeof setupDraft>[2]): Promise<{ d: Draft; election: ElectionJson; path: string }> => {
    const d = await setupDraft(ctx, org, { trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    return { d, election, path: `/elections/${d.electionId}/turnout` };
  };
  const vote = async (election: ElectionJson, n: number) => {
    const r = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
    assert.equal(r.res.status, 200);
  };

  it("NONE: 누구에게도 없는 페이지 (404)", async () => {
    const { path } = await open({ count: 40, turnoutVisibility: "NONE" });
    assert.equal((await ctx.call("GET", path)).status, 404);
    assert.equal((await ctx.call("GET", path, { token: (await ctx.login(sid(1))).token })).status, 404);
    assert.equal((await ctx.call("GET", path, { token: org.orgAdmin.token })).status, 404);
  });

  it("ELECTORATE: 로그인한 선거인만 (없으면 401, 선거인이 아니면 403)", async () => {
    const { path, election } = await open({ count: 40, turnoutVisibility: "ELECTORATE", turnoutRefreshMin: 0 });
    const anon = await ctx.call("GET", path);
    assert.equal(anon.status, 401);
    assert.equal(anon.body.electorate, undefined);
    const outsider = await ctx.call("GET", path, { token: (await ctx.login(sid(500))).token });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.body.code, "NOT_ELIGIBLE");
    assert.equal((await ctx.call("GET", path, { token: org.orgAdmin.token })).status, 403, "관리자라도 선거인이 아니면 볼 수 없다");
    assert.equal((await ctx.call("GET", path, { token: "broken" })).status, 401);

    await vote(election, 1);
    const elector = await ctx.call("GET", path, { token: (await ctx.login(sid(2))).token });
    assert.equal(elector.status, 200);
    assert.deepEqual(
      { electorate: elector.body.electorate, voted: elector.body.voted, pct: elector.body.pct, status: elector.body.status },
      { electorate: 40, voted: 1, pct: 2.5, status: "OPEN" },
    );
  });

  it("PUBLIC: 로그인 없이 보고, 갱신 주기 안에서는 값이 바뀌지 않는다", async () => {
    const { path, election, d } = await open({ count: 40, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10, rules: { quorum: { enabled: true, turnoutPct: 5 } } });
    const first = await ctx.call("GET", path);
    assert.equal(first.status, 200);
    assert.deepEqual(Object.keys(first.body).sort(), ["closesAt", "electorate", "pct", "quorumMet", "quorumPct", "status", "turnoutVisibility", "updatedAt", "visibility", "voted"]);
    assert.deepEqual(
      { electorate: first.body.electorate, voted: first.body.voted, pct: first.body.pct, quorumPct: first.body.quorumPct, quorumMet: first.body.quorumMet },
      { electorate: 40, voted: 0, pct: 0, quorumPct: 5, quorumMet: false },
    );
    assert.equal(first.body.closesAt, ctx.box.registered.get(d.electionId)!.closesAt);

    await vote(election, 1);
    await vote(election, 2);
    ctx.clock.advance(9 * MIN);
    const cached = await ctx.call("GET", path);
    assert.equal(cached.body.voted, 0, "10분이 지나기 전에는 앞의 값 그대로");
    assert.equal(cached.body.updatedAt, first.body.updatedAt);

    ctx.clock.advance(2 * MIN);
    const fresh = await ctx.call("GET", path);
    assert.deepEqual({ voted: fresh.body.voted, pct: fresh.body.pct, quorumMet: fresh.body.quorumMet }, { voted: 2, pct: 5, quorumMet: true });
    assert.notEqual(fresh.body.updatedAt, first.body.updatedAt);

    // 마감 직전에 한 표가 더 들어왔다. 마감 뒤 첫 조회에서 최종값으로 굳는다.
    await vote(election, 3);
    ctx.clock.advance(10 * HOUR);
    try {
      const final = await ctx.call("GET", path);
      assert.deepEqual({ voted: final.body.voted, status: final.body.status }, { voted: 3, status: "CLOSED" });
      ctx.clock.advance(HOUR);
      assert.equal((await ctx.call("GET", path)).body.updatedAt, final.body.updatedAt, "마감 뒤에는 다시 계산하지 않는다");
      ctx.clock.advance(-HOUR);
    } finally {
      ctx.clock.advance(-10 * HOUR - 11 * MIN);
    }
  });

  it("개표 기준 strict: '초과'여야 충족", async () => {
    const { path, election } = await open({ count: 40, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0, rules: { quorum: { enabled: true, turnoutPct: 5, strict: true } } });
    await vote(election, 1);
    await vote(election, 2);
    assert.equal((await ctx.call("GET", path)).body.quorumMet, false, "정확히 5% 는 과반(초과) 기준을 채우지 못한다");
    await vote(election, 3);
    assert.equal((await ctx.call("GET", path)).body.quorumMet, true);
  });

  it("마감 후에만(-1): 마감 전에는 비율을 주지 않는다", async () => {
    const { path, election } = await open({ count: 40, turnoutVisibility: "PUBLIC", turnoutRefreshMin: -1 });
    await vote(election, 1);
    const during = await ctx.call("GET", path);
    assert.equal(during.status, 200);
    assert.deepEqual({ pct: during.body.pct, voted: during.body.voted, updatedAt: during.body.updatedAt, electorate: during.body.electorate }, { pct: null, voted: undefined, updatedAt: null, electorate: 40 });
    ctx.clock.advance(10 * HOUR);
    try {
      const final = await ctx.call("GET", path);
      assert.deepEqual({ voted: final.body.voted, pct: final.body.pct }, { voted: 1, pct: 2.5 });
    } finally {
      ctx.clock.advance(-10 * HOUR);
    }
  });

  it("선거인 30명 미만: 마감 전에는 인원수도 비율도 알리지 않는다 (비율만으로 인원수가 드러난다)", async () => {
    const { path, election, d } = await open({ count: 29, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10, rules: { revote: false, quorum: { enabled: true, turnoutPct: 3 } } });
    await vote(election, 1);
    const r = await ctx.call("GET", path);
    assert.equal(r.status, 200);
    assert.ok(!("electorate" in r.body) && !("voted" in r.body));
    assert.deepEqual({ pct: r.body.pct, quorumMet: r.body.quorumMet, updatedAt: r.body.updatedAt, quorumPct: r.body.quorumPct }, { pct: null, quorumMet: null, updatedAt: null, quorumPct: 3 });
    // 마감한 뒤에는 비율을 알린다
    ctx.clock.set(new Date((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).closesAt.getTime() + 1000));
    try {
      const done = await ctx.call("GET", path);
      assert.deepEqual({ pct: done.body.pct, quorumMet: done.body.quorumMet }, { pct: 3.4, quorumMet: true });
      assert.ok(!("electorate" in done.body) && !("voted" in done.body));
    } finally {
      ctx.clock.set(new Date());
    }

    const thirty = await open({ count: 30, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10 });
    const r30 = await ctx.call("GET", thirty.path);
    assert.equal(r30.body.electorate, 30);
    assert.equal(r30.body.voted, 0);
  });

  it("선거인 30명 미만이면 실시간 공개로는 확정할 수 없다", async () => {
    const d = await setupDraft(ctx, org, { count: 29, trustees: 2, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0 });
    await assert.rejects(freeze(ctx, org, d), /TURNOUT_REALTIME_TOO_SMALL/);
    // 공개하지 않는 선거라면 상관없다
    assert.equal((await ctx.call("PATCH", `/elections/${d.electionId}`, { token: org.orgAdmin.token, body: { turnoutVisibility: "NONE" } })).status, 200);
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/freeze`, { token: org.orgAdmin.token })).status, 200);
  });

  it("확정한 뒤 명부가 30명 아래로 줄면 실시간 공개가 '마감 후에만'으로 바뀐다", async () => {
    const d = await setupDraft(ctx, org, { count: 30, trustees: 2, opensInMs: HOUR, durationMs: 10 * HOUR, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0 });
    const election = await freeze(ctx, org, d);
    const t = org.orgAdmin.token;
    const E = `/elections/${d.electionId}`;
    const entry = await ctx.prisma.electorateEntry.findFirstOrThrow({ where: { electionId: d.electionId, studentId: sid(30) } });
    const removed = await ctx.call("POST", `${E}/electorate`, { token: t, body: { op: "REMOVE", entryId: entry.id, reason: "명부 정정" } });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.turnoutRefreshMin, -1);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "electorate.remove", resourceId: d.electionId } });
    assert.deepEqual({ to: (log.detail as Record<string, unknown>).turnoutRefreshMin, from: (log.detail as Record<string, unknown>).turnoutRefreshMinBefore }, { to: -1, from: 0 });

    ctx.clock.set(new Date(Date.now() + 2 * HOUR));
    try {
      const seen: unknown[] = [];
      for (const n of [1, 2]) {
        await vote(election, n);
        seen.push((await ctx.call("GET", `${E}/turnout`)).body.pct);
      }
      assert.deepEqual(seen, [null, null], "투표할 때마다 오르는 비율이 보이지 않는다");
    } finally {
      ctx.clock.set(new Date());
    }
  });

  it("확정 전(초안)에는 투표율 페이지가 없다", async () => {
    const d = await setupDraft(ctx, org, { count: 40, trustees: 2, turnoutVisibility: "PUBLIC" });
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}/turnout`)).status, 404);
    assert.equal((await ctx.call("GET", "/elections/no-such-election/turnout")).status, 404);
  });
});
