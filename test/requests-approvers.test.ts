import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Ctx, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("수동 승인의 다자 승인", () => {
  let ctx: Ctx;
  let org: Org;
  let a: { token: string; id: string };
  let b: { token: string; id: string };
  let c: { token: string; id: string };
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    a = org.orgAdmin;
    b = await member(ctx, org, 801, "ELIGIBILITY_REVIEWER");
    c = await member(ctx, org, 802, "ELIGIBILITY_REVIEWER");
  });
  after(() => ctx.close());

  const open = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 1, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    return { d, election, E: `/elections/${d.electionId}` };
  };

  it("수동 승인에 승인자 2명을 건 선거: 두 심사자가 승인해야 명부에 들어간다", async () => {
    const { d, election, E } = await open({ approvalRules: { MANUAL_APPROVAL: 2 } });
    const base = `${E}/eligibility-requests`;
    const outsider = await ctx.login(sid(120), "박신청");
    const filed = await ctx.call("POST", base, { token: outsider.token, body: { reason: "명부에서 빠졌어요" } });
    const rid = filed.body.id;

    const first = await ctx.call("POST", `${base}/${rid}/approve`, { token: a.token, body: { note: "재학 확인" } });
    assert.equal(first.status, 200);
    assert.deepEqual(first.body, { id: rid, status: "PENDING", approvals: 1, requiredApprovals: 2 });
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 4);
    assert.equal((await obtainToken(ctx, election, outsider.token)).res.body.code, "NOT_ELIGIBLE");
    // 신청자에게는 아직 대기 중으로만 보인다(중간 메모는 보이지 않는다)
    const mine = await ctx.call("GET", `${base}/me`, { token: outsider.token });
    assert.deepEqual({ status: mine.body.request.status, note: mine.body.request.note }, { status: "PENDING", note: null });
    assert.equal((await ctx.call("POST", `${base}/${rid}/approve`, { token: a.token, body: {} })).body.code, "ALREADY_APPROVED");

    const seenByA = (await ctx.call("GET", base, { token: a.token })).body[0];
    assert.deepEqual({ approvals: seenByA.approvals, need: seenByA.requiredApprovals, byMe: seenByA.approvedByMe, approvable: seenByA.approvable }, { approvals: 1, need: 2, byMe: true, approvable: false });
    const seenByB = (await ctx.call("GET", base, { token: b.token })).body[0];
    assert.deepEqual({ approvals: seenByB.approvals, byMe: seenByB.approvedByMe, approvable: seenByB.approvable }, { approvals: 1, byMe: false, approvable: true });

    const second = await ctx.call("POST", `${base}/${rid}/approve`, { token: b.token, body: {} });
    assert.deepEqual(second.body, { id: rid, status: "APPROVED", approvals: 2, requiredApprovals: 2, electorate: 5 });
    assert.equal((await obtainToken(ctx, election, outsider.token)).res.status, 200);
    const action = await ctx.prisma.pendingAction.findFirstOrThrow({ where: { electionId: d.electionId, kind: "MANUAL_APPROVAL" }, include: { approvals: true } });
    assert.deepEqual({ status: action.status, need: action.requiredApprovals, approvals: action.approvals.length }, { status: "EXECUTED", need: 2, approvals: 2 });

    // 한 명이 승인한 뒤 다른 심사자가 반려하면 반려로 끝난다
    const other = await ctx.login(sid(121), "최신청");
    const f2 = await ctx.call("POST", base, { token: other.token, body: { reason: "넣어 주세요" } });
    await ctx.call("POST", `${base}/${f2.body.id}/approve`, { token: a.token, body: {} });
    const rej = await ctx.call("POST", `${base}/${f2.body.id}/reject`, { token: c.token, body: { note: "졸업생이에요" } });
    assert.deepEqual(rej.body, { id: f2.body.id, status: "REJECTED", approvals: 1, requiredApprovals: 2 });
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 5);
    assert.equal((await ctx.call("GET", `${base}/me`, { token: other.token })).body.request.note, "졸업생이에요");
    // 수동 승인의 처리 기록은 선거 진행 요청 목록에 섞이지 않는다
    assert.deepEqual((await ctx.call("GET", `${E}/actions`, { token: a.token })).body, []);
  });
});
