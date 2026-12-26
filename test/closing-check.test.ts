import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type BoardJson, chainNext, genesisOf } from "gpyo-crypto";
import { errorAllowance } from "../src/elections/status.js";
import { type Ctx, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

/** 게시판에서 고른 기록만 남기고 체인을 처음부터 다시 이은 것: 투표함 운영자가 내놓을 수 있는, 그 자체로는 흠이 없는 게시판 */
const rechained = (board: BoardJson, keep: number[]): BoardJson => {
  const out = structuredClone(board);
  let prev = genesisOf(out.election);
  out.entries = keep.map((i) => {
    const e = structuredClone(board.entries[i]);
    prev = e.chainHash = chainNext(prev, e.token, e.revision, e.receipt);
    return e;
  });
  out.tally = null;
  return out;
};

describe("마감 공고와 개표: 투표함의 값을 이 서비스가 아는 것과 견준다", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  /** 선거인 6명 가운데 5명이 투표한, 아직 투표 중인 선거 */
  const voted = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 6, opensInMs: -HOUR, durationMs: 10 * HOUR, contests: [{ title: "신임", type: "YES_NO" }], ...o });
    const election = await freeze(ctx, org, d);
    for (let n = 1; n <= 5; n++) {
      const got = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
      ctx.box.cast(d.electionId, got.token, got.signature!, [n === 1 ? 1 : 0]);
    }
    return { d, E: `/elections/${d.electionId}`, full: structuredClone(ctx.box.boards.get(d.electionId)!) };
  };
  const refused = (id: string) => ctx.prisma.auditLog.findMany({ where: { action: "election.closing.refused", resourceId: id } });

  it("받아들이는 오차: 한도(기본 10%)의 건수, 적어도 한 건", () => {
    assert.equal(errorAllowance({}, 6), 1);
    assert.equal(errorAllowance({}, 300), 30);
    assert.equal(errorAllowance({ errorLimitPct: 2 }, 300), 6);
    assert.equal(errorAllowance({ errorLimitPct: 0 }, 300), 1);
  });

  it("표를 한 장만 남긴 게시판: 마감 공고를 적지 않고, 개표하지 않는다", async () => {
    const { d, E, full } = await voted();
    ctx.clock.advance(11 * HOUR);
    ctx.box.boards.set(d.electionId, rechained(full, [0]));

    const pub = await ctx.call("GET", `${E}/closing`);
    assert.equal(pub.body.closing, null);
    assert.deepEqual(pub.body.closingBlocked, { code: "BOARD_SHORT", entries: 1, issued: 5, allowed: 1, observedEntries: null });
    const mine = await ctx.call("GET", E, { token: d.trustees[0].token });
    assert.equal(mine.body.closing, null, "위원이 견줄 공고가 없다");
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.closingBlocked.code, "BOARD_SHORT");
    assert.equal((await refused(d.electionId)).length, 1, "같은 이유는 한 번만 적는다");

    // 위원들이 속아 그 한 장을 복호화했더라도 결과로 저장하지 않는다
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    const r = await ctx.call("POST", `${E}/tally`, { token: t });
    assert.equal(r.status, 422);
    assert.equal(r.body.code, "BOARD_SHORT");
    assert.equal(await ctx.prisma.tallyResult.count({ where: { electionId: d.electionId } }), 0);

    // 온전한 게시판이면 공고를 적고(발급 수와 함께) 개표한다
    ctx.box.boards.set(d.electionId, structuredClone(full));
    const ok = await ctx.call("GET", `${E}/closing`);
    assert.deepEqual({ entries: ok.body.closing.entries, issued: ok.body.closing.issued, blocked: ok.body.closingBlocked }, { entries: 5, issued: 5, blocked: null });
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).status, 200);
  });

  it("투표 중에 본 게시판과 기록 수는 같은데 체인이 다르면 공고를 적지 않는다", async () => {
    const { d, E, full } = await voted();
    // 관리 화면이 투표함을 읽을 때 (기록 수, 체인 해시)를 적어 둔다
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.boxBallots, 5);
    assert.equal(await ctx.prisma.boardObservation.count({ where: { electionId: d.electionId } }), 1);
    ctx.clock.advance(11 * HOUR);
    ctx.box.boards.set(d.electionId, rechained(full, [4, 3, 2, 1, 0]));
    const pub = await ctx.call("GET", `${E}/closing`);
    assert.equal(pub.body.closing, null);
    assert.deepEqual(pub.body.closingBlocked, { code: "BOARD_REWRITTEN", entries: 5, issued: 5, allowed: 1, observedEntries: 5 });
  });

  it("앞부분을 바꿔 다시 이은 게시판은 개표할 때 걸린다", async () => {
    const { d, E, full } = await voted();
    // 세 장이 들어온 때의 게시판을 본 적이 있다고 하자
    await ctx.prisma.boardObservation.create({ data: { electionId: d.electionId, entries: 3, head: full.entries[2].chainHash, observedAt: new Date() } });
    ctx.clock.advance(11 * HOUR);
    // 첫 표를 빼고 다시 이었다: 기록 수(4)는 받아들이는 오차 안이라 머리만 봐서는 알 수 없다
    ctx.box.boards.set(d.electionId, rechained(full, [1, 2, 3, 4]));
    assert.equal((await ctx.call("GET", `${E}/closing`)).body.closing.entries, 4);
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    const r = await ctx.call("POST", `${E}/tally`, { token: t });
    assert.equal(r.status, 502);
    assert.equal(r.body.code, "BOARD_REWRITTEN");
    assert.equal(await ctx.prisma.tallyResult.count({ where: { electionId: d.electionId } }), 0);
  });
});
