import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { type Ctx, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const QUORUM = { enabled: true, turnoutPct: 50 };
const WHY = "선거관리위원회가 12월 3일 회의에서 개표하기로 의결했습니다.";

describe("개표 기준 미달 강제 개표", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  /** 투표 중인 선거(선거인 4명, 10시간) */
  const open = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: o.ballotType === "OPEN" ? 0 : 1, opensInMs: -HOUR, durationMs: 10 * HOUR, rules: { revote: false, quorum: QUORUM }, ...o });
    const E = `/elections/${d.electionId}`;
    const election = o.ballotType === "OPEN" ? null : await freeze(ctx, org, d);
    if (!election) assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
    const vote = async (n: number, choices = [0, 0]) => {
      const u = await ctx.login(sid(n));
      const tk = await obtainToken(ctx, election!, u.token);
      assert.equal(tk.res.status, 200);
      ctx.box.cast(d.electionId, tk.token, tk.signature!, choices);
    };
    const end = async () => {
      const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
      ctx.clock.set(new Date(e.closesAt.getTime() + 1000));
    };
    return { d, election, E, vote, end };
  };
  const audits = (electionId: string, action: string) =>
    ctx.prisma.auditLog.findMany({ where: { resourceId: electionId, action }, orderBy: { seq: "asc" } });
  const force = (E: string, token = t, body: unknown = { reason: WHY }) => ctx.call("POST", `${E}/tally/force`, { token, body });

  it("마감했고 기준에 못 미친 선거만, 이유를 적어, 종결 권한이 있는 사람이 정한다. 결과에 그 사실과 이유가 실린다", async () => {
    const { d, E, vote, end } = await open();
    await vote(1);
    assert.equal((await force(E)).body.code, "ELECTION_NOT_CLOSED", "투표 중");
    await end();
    assert.equal((await force(E, t, {})).status, 400, "이유가 없으면 안 된다");
    assert.equal((await force(E, t, { reason: "   " })).status, 400);
    const observer = await member(ctx, org, 701, "OBSERVER");
    for (const token of [observer.token, d.trustees[0].token, (await ctx.login(sid(1))).token]) assert.equal((await force(E, token)).status, 403);
    assert.ok(ctx.box.held.has(d.electionId), "아직 투표함은 닫혀 있다");

    const r = await force(E);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { id: d.electionId, status: "CLOSED", action: null });
    assert.ok(!ctx.box.held.has(d.electionId), "투표함이 부분 복호화를 받는다");
    assert.deepEqual((await audits(d.electionId, "election.tally.force")).map((x) => [x.actorId, x.detail]), [
      [org.orgAdmin.id, { electorate: 4, issued: 1, quorumPct: 50, turnoutPct: 25, actionId: null }],
    ]);
    const admin = await ctx.call("GET", `${E}/admin`, { token: t });
    assert.deepEqual({ met: admin.body.quorumMet, reason: admin.body.forcedTally.reason, released: admin.body.tallyReleasedAt }, { met: false, reason: WHY, released: admin.body.forcedTally.decidedAt });
    assert.equal((await ctx.call("GET", E, { token: d.trustees[0].token })).body.forcedTally.reason, WHY, "개표 위원도 왜 여는지 본다");

    // 다시 정할 수 없고, 정한 뒤에는 연장할 수 없다. 개표 기준 확인은 이미 풀린 것으로 답한다.
    assert.equal((await force(E)).body.code, "TALLY_FORCED");
    assert.equal((await ctx.call("POST", `${E}/tally/release`, { token: d.trustees[0].token })).body.released, true);
    assert.equal(ctx.box.released.filter((x) => x === d.electionId).length, 1);
    assert.equal((await ctx.call("GET", `${E}/result`)).status, 404, "개표하기 전에는 결과가 없다");

    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.status, "TALLIED");
    assert.equal((await ctx.call("GET", `${E}/tally`, { token: t })).body.forcedTally.reason, WHY);
    assert.equal((await ctx.call("POST", `${E}/publish`, { token: t })).status, 200);
    const result = await ctx.call("GET", `${E}/result`);
    assert.deepEqual(
      { status: result.body.status, counts: result.body.counts, quorum: result.body.outcome.quorum, reason: result.body.forcedTally.reason },
      { status: "PUBLISHED", counts: [[1, 0, 0], [1, 0]], quorum: { quorumPct: 50, quorumMet: false }, reason: WHY },
    );
    ctx.clock.set(new Date());

    // 공개 기록은 강제 개표와 무관하게 그대로 검증된다 (게시판의 형식은 바뀌지 않는다)
    const verify = process.env.GPYO_VERIFY;
    if (verify) {
      const dir = mkdtempSync(join(tmpdir(), "gpyo-force-"));
      try {
        const file = join(dir, "board.json");
        writeFileSync(file, JSON.stringify(await ctx.box.getBoard(d.electionId)));
        assert.match(execFileSync("python3", [verify, file], { encoding: "utf8" }), /검증 성공/);
      } finally {
        rmSync(dir, { recursive: true });
      }
    }
  });

  it("기준을 채웠거나 기준이 없는 선거에는 쓸 수 없다", async () => {
    const met = await open();
    await met.vote(1);
    await met.vote(2);
    await met.end();
    assert.equal((await force(met.E)).body.code, "QUORUM_MET");
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: met.d.electionId } })).tallyForcedAt, null);
    ctx.clock.set(new Date());
    const none = await open({ rules: { revote: false } });
    await none.end();
    assert.equal((await force(none.E)).body.code, "QUORUM_MET");
    ctx.clock.set(new Date());
  });

  it("승인자 수를 정한 선거: 다른 관리자가 승인해야 열리고, 그때 조건을 다시 본다. 기다리던 연장 요청은 만료된다", async () => {
    const other = await member(ctx, org, 702);
    const { d, E, vote, end } = await open({
      rules: { revote: false, quorum: QUORUM, extension: { enabled: true, max: 2 } }, approvalRules: { FORCE_TALLY: 2, EXTEND: 2, countProposer: true },
    });
    await vote(1);
    await end();
    const p = await force(E);
    assert.deepEqual({ kind: p.body.action.kind, st: p.body.action.status, need: p.body.action.requiredApprovals, reason: p.body.action.reason }, { kind: "FORCE_TALLY", st: "PENDING", need: 1, reason: WHY });
    assert.ok(ctx.box.held.has(d.electionId));
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.forcedTally, null);
    assert.equal((await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: t, body: {} })).body.code, "SELF_APPROVAL");
    const closesAt = new Date(ctx.clock.now().getTime() + HOUR).toISOString();
    const ext = await ctx.call("POST", `${E}/extend`, { token: other.token, body: { closesAt, reason: "투표율 미달" } });
    assert.equal(ext.body.action.status, "PENDING");

    const inbox = (await ctx.call("GET", "/pending-actions", { token: other.token })).body.find((x: { id: string }) => x.id === p.body.action.id);
    assert.equal(inbox.canDecide, true);
    const ok = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: other.token, body: {} });
    assert.equal(ok.body.action.status, "EXECUTED");
    assert.ok(!ctx.box.held.has(d.electionId));
    assert.equal((await ctx.prisma.pendingAction.findUniqueOrThrow({ where: { id: ext.body.action.id } })).status, "EXPIRED");
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt, reason: "x" } })).body.code, "TALLY_FORCED");
    const log = (await audits(d.electionId, "election.tally.force"))[0];
    assert.equal(log.actorId, org.orgAdmin.id);
    assert.deepEqual(log.detail, { electorate: 4, issued: 1, quorumPct: 50, turnoutPct: 25, expiredActions: 1, actionId: p.body.action.id, approverIds: [other.id] });
    ctx.clock.set(new Date());
  });

  it("승인을 기다리는 동안 투표가 연장되면 승인해도 실행되지 않는다", async () => {
    const other = await member(ctx, org, 703);
    const { d, E, vote, end } = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true } }, approvalRules: { FORCE_TALLY: 2, countProposer: true } });
    await vote(1);
    await end();
    const p = await force(E);
    const closesAt = new Date(ctx.clock.now().getTime() + HOUR).toISOString();
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt, reason: "투표율 미달" } })).body.status, "OPEN");
    const late = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: other.token, body: {} });
    assert.equal(late.body.code, "ELECTION_NOT_CLOSED");
    assert.ok(ctx.box.held.has(d.electionId));
    ctx.clock.set(new Date());
  });

  it("강제 개표 설정이 없던 때에 확정한 선거는 미개표 종결의 승인자 수를 따른다", async () => {
    const { E, end } = await open({ approvalRules: { CLOSE_UNOPENED: 3, countProposer: true } });
    await end();
    assert.equal((await force(E)).body.action.requiredApprovals, 2);
    ctx.clock.set(new Date());
  });

  it("투표함이 응답하지 않으면 아무것도 바뀌지 않는다", async () => {
    const { d, E, end } = await open();
    await end();
    const release = ctx.box.releaseDecryptions.bind(ctx.box);
    ctx.box.releaseDecryptions = () => Promise.reject(new Error("down"));
    try {
      assert.equal((await force(E)).status, 500);
    } finally {
      ctx.box.releaseDecryptions = release;
    }
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.deepEqual([e.tallyForcedAt, e.tallyForcedReason, e.tallyReleasedAt], [null, null, null]);
    assert.equal((await audits(d.electionId, "election.tally.force")).length, 0);
    ctx.clock.set(new Date());
  });

  it("기명투표도 강제로 개표할 수 있고, 투표함은 부르지 않는다", async () => {
    const { d, E, end } = await open({ ballotType: "OPEN" });
    await ctx.call("POST", `${E}/open-ballot`, { token: (await ctx.login(sid(1))).token, body: { choices: [1, 0] } });
    await end();
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.code, "QUORUM_NOT_MET");
    assert.equal((await force(E)).status, 200);
    assert.ok(!ctx.box.released.includes(d.electionId));
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.status, "TALLIED");
    const stored = await ctx.call("GET", `${E}/tally`, { token: t });
    assert.deepEqual({ counts: stored.body.counts, met: stored.body.outcome.quorum.quorumMet, reason: stored.body.forcedTally.reason }, { counts: [[0, 1, 0], [1, 0]], met: false, reason: WHY });
    ctx.clock.set(new Date());
  });
});
