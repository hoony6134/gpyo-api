import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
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

  it("승인자가 여럿 필요한 선거에서는 확정한 뒤에 세운 심사자가 승인 수를 채울 수 없다", async () => {
    const { d, E } = await open({ approvalRules: { MANUAL_APPROVAL: 2 } });
    const base = `${E}/eligibility-requests`;
    const applicant = await ctx.login(sid(130), "지인");
    const rid = (await ctx.call("POST", base, { token: applicant.token, body: { reason: "넣어 주세요" } })).body.id;
    // 관리자가 한 번 승인하고, 두 번째 승인을 채워 줄 심사자를 새로 세운다
    assert.equal((await ctx.call("POST", `${base}/${rid}/approve`, { token: a.token, body: {} })).body.status, "PENDING");
    const late = await ctx.login(sid(131), "새 심사자");
    const g = await ctx.call("POST", "/grants", { token: a.token, body: { userId: late.id, role: "ELIGIBILITY_REVIEWER", resourceType: "ELECTION", resourceId: d.electionId } });
    assert.equal(g.status, 201);
    assert.equal((await ctx.call("GET", base, { token: late.token })).body[0].approvable, false);
    for (const verb of ["approve", "reject"]) {
      const r = await ctx.call("POST", `${base}/${rid}/${verb}`, { token: late.token, body: { note: "x" } });
      assert.equal(r.status, 403, verb);
      assert.equal(r.body.code, "APPROVER_NOT_STANDING");
    }
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 4);
    // 확정할 때부터 심사 권한이 있던 사람이 승인하면 들어간다
    assert.equal((await ctx.call("POST", `${base}/${rid}/approve`, { token: b.token, body: {} })).body.status, "APPROVED");

    // 승인자 한 명으로 충분한 선거에서는 나중에 세운 심사자도 처리한다(지킬 승인 수가 없다)
    const single = await open();
    const sbase = `${single.E}/eligibility-requests`;
    const other = await ctx.login(sid(132), "최신청");
    const rid2 = (await ctx.call("POST", sbase, { token: other.token, body: { reason: "넣어 주세요" } })).body.id;
    const late2 = await ctx.login(sid(133), "새 심사자2");
    await ctx.call("POST", "/grants", { token: a.token, body: { userId: late2.id, role: "ELIGIBILITY_REVIEWER", resourceType: "ELECTION", resourceId: single.d.electionId } });
    assert.equal((await ctx.call("POST", `${sbase}/${rid2}/approve`, { token: late2.token, body: {} })).body.status, "APPROVED");
  });

  it("선거가 끝나 닫힌 신청은 반려가 아니다: 상태가 CLOSED 이고, 모이던 승인의 메모와 이름은 드러나지 않는다", async () => {
    const { E } = await open({ approvalRules: { MANUAL_APPROVAL: 2 } });
    const base = `${E}/eligibility-requests`;
    const [half, fresh, refused] = [await ctx.login(sid(130), "정신청"), await ctx.login(sid(131), "한신청"), await ctx.login(sid(132), "윤신청")];
    const file = async (u: { token: string }) => (await ctx.call("POST", base, { token: u.token, body: { reason: "명부에서 빠졌어요" } })).body.id as string;
    const [h, , r] = [await file(half), await file(fresh), await file(refused)];
    assert.equal((await ctx.call("POST", `${base}/${h}/approve`, { token: a.token, body: { note: "내부 메모" } })).body.status, "PENDING");
    assert.equal((await ctx.call("POST", `${base}/${r}/reject`, { token: b.token, body: { note: "졸업생이에요" } })).body.status, "REJECTED");
    assert.equal((await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "후보 사퇴" } })).status, 200);

    for (const u of [half, fresh]) {
      const mine = await ctx.call("GET", `${base}/me`, { token: u.token });
      assert.deepEqual({ st: mine.body.request.status, note: mine.body.request.note, decided: !!mine.body.request.decidedAt, can: mine.body.canRequest }, { st: "CLOSED", note: null, decided: true, can: false });
    }
    const rejected = (await ctx.call("GET", `${base}/me`, { token: refused.token })).body.request;
    assert.deepEqual([rejected.status, rejected.note], ["REJECTED", "졸업생이에요"]);
    const list = (await ctx.call("GET", base, { token: c.token })).body as { id: string; status: string; decidedBy: string | null; note: string | null; approvable: boolean }[];
    assert.deepEqual(list.filter((x) => x.status === "CLOSED").map((x) => [x.decidedBy, x.note, x.approvable]), [[null, null, false], [null, null, false]]);
    assert.equal((await ctx.call("POST", `${base}/${h}/approve`, { token: b.token, body: {} })).body.code, "REQUEST_ALREADY_DECIDED");
    assert.deepEqual((await ctx.call("GET", `${base}/summary`)).body, { approved: 0, rejected: 1, closed: 2, pending: 0, approvedByKind: {}, electorate: 4 });
  });

  it("예전에 반려로 적힌 자동 종료 신청만 CLOSED 로 옮긴다: 심사자가 반려한 신청과 끝나지 않은 선거의 신청은 그대로다", async () => {
    const sql = readFileSync("prisma/migrations/20261225191000_backfill_closed_requests/migration.sql", "utf8");
    const now = new Date();
    const make = async (E: string, n: number, action?: "REJECTED" | "EXPIRED") => {
      const u = await ctx.login(sid(n), "김지스트");
      const electionId = E.split("/")[2];
      const act = action ? await ctx.prisma.pendingAction.create({ data: { electionId, kind: "MANUAL_APPROVAL", payload: {}, proposerId: a.id, requiredApprovals: 2, status: action } }) : null;
      return (await ctx.prisma.eligibilityRequest.create({ data: { electionId, userId: u.id, kind: "OTHER", reason: "x", status: "REJECTED", decidedAt: now, actionId: act?.id ?? null } })).id;
    };
    const ended = await open();
    const running = await open();
    const ids = [await make(ended.E, 140), await make(ended.E, 141, "EXPIRED"), await make(ended.E, 142, "REJECTED"), await make(running.E, 143)];
    assert.equal((await ctx.call("POST", `${ended.E}/cancel`, { token: a.token, body: { reason: "x" } })).status, 200);
    await ctx.prisma.$executeRawUnsafe(sql);
    const rows = await ctx.prisma.eligibilityRequest.findMany({ where: { id: { in: ids } } });
    assert.deepEqual(ids.map((id) => rows.find((r) => r.id === id)!.status), ["CLOSED", "CLOSED", "REJECTED", "REJECTED"]);
  });
});
