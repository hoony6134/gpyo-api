import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Ctx, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const QUORUM = { enabled: true, turnoutPct: 50 };

describe("다자 승인", () => {
  let ctx: Ctx;
  let org: Org;
  let a: { token: string; id: string };
  let b: { token: string; id: string };
  let c: { token: string; id: string };
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    a = org.orgAdmin;
    b = await member(ctx, org, 801);
    c = await member(ctx, org, 802);
  });
  after(() => ctx.close());

  const open = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    return { d, election, E: `/elections/${d.electionId}` };
  };
  const closesAt = async (id: string) => (await ctx.prisma.election.findUniqueOrThrow({ where: { id } })).closesAt;
  const actions = (electionId: string) => ctx.prisma.auditLog.findMany({ where: { resourceId: electionId, action: { startsWith: "action." } }, orderBy: { seq: "asc" } });

  it("승인자 수가 2 이상이면 바로 실행하지 않고, 발의자가 아닌 사람들이 승인해야 실행된다", async () => {
    const { d, E } = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true } }, approvalRules: { EXTEND: 2 } });
    const was = await closesAt(d.electionId);
    const next = new Date(was.getTime() + 2 * HOUR).toISOString();

    const p = await ctx.call("POST", `${E}/extend`, { token: a.token, body: { closesAt: next, reason: "투표율 미달" } });
    assert.equal(p.status, 200);
    const id = p.body.action.id;
    assert.deepEqual(
      { status: p.body.status, kind: p.body.action.kind, st: p.body.action.status, need: p.body.action.requiredApprovals, got: p.body.action.approvalCount, mine: p.body.action.mine, can: p.body.action.canDecide, closesAt: p.body.action.closesAt },
      { status: "OPEN", kind: "EXTEND", st: "PENDING", need: 2, got: 0, mine: true, can: false, closesAt: next },
    );
    assert.equal((await closesAt(d.electionId)).getTime(), was.getTime(), "아직 바뀌지 않았다");
    assert.equal(new Date(p.body.action.expiresAt).getTime() - new Date(p.body.action.createdAt).getTime(), 72 * HOUR);

    // 같은 요청을 또 낼 수 없다
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: b.token, body: { closesAt: next, reason: "x" } })).body.code, "ACTION_PENDING");
    // 발의자는 스스로 승인할 수 없고, 권한이 없는 사람도 안 된다
    const self = await ctx.call("POST", `${E}/actions/${id}/approve`, { token: a.token, body: {} });
    assert.equal(self.status, 403);
    assert.equal(self.body.code, "SELF_APPROVAL");
    const voter = await ctx.login(sid(1));
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/approve`, { token: voter.token, body: {} })).status, 403);
    assert.equal((await ctx.call("GET", `${E}/actions`, { token: voter.token })).status, 403);

    const first = await ctx.call("POST", `${E}/actions/${id}/approve`, { token: b.token, body: { note: "확인했어요" } });
    assert.equal(first.status, 200);
    assert.deepEqual({ st: first.body.action.status, got: first.body.action.approvalCount }, { st: "PENDING", got: 1 });
    assert.equal((await closesAt(d.electionId)).getTime(), was.getTime());
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/approve`, { token: b.token, body: {} })).body.code, "ALREADY_APPROVED");

    // 목록: 선거 화면과 내 승인함
    const listB = await ctx.call("GET", `${E}/actions`, { token: b.token });
    assert.deepEqual(listB.body.map((x: { id: string; canDecide: boolean }) => [x.id, x.canDecide]), [[id, false]]);
    const inboxC = await ctx.call("GET", "/pending-actions", { token: c.token });
    assert.deepEqual(inboxC.body.map((x: { id: string; canDecide: boolean; electionTitle: string }) => [x.id, x.canDecide, x.electionTitle]), [[id, true, "제16대 G하우스장 선거"]]);
    assert.deepEqual((await ctx.call("GET", "/pending-actions", { token: voter.token })).body, []);

    const second = await ctx.call("POST", `${E}/actions/${id}/approve`, { token: c.token, body: {} });
    assert.equal(second.status, 200);
    assert.deepEqual({ st: second.body.action.status, got: second.body.action.approvalCount, closesAt: second.body.closesAt }, { st: "EXECUTED", got: 2, closesAt: next });
    assert.equal((await closesAt(d.electionId)).toISOString(), next);
    assert.equal(ctx.box.registered.get(d.electionId)!.closesAt, next);
    const ext = await ctx.prisma.extension.findFirstOrThrow({ where: { electionId: d.electionId } });
    assert.equal(ext.actionId, id);

    // 실행 기록의 행위자는 발의자, 승인한 사람들이 함께 남는다
    const exec = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.extend" } });
    assert.equal(exec.actorId, a.id);
    assert.deepEqual((exec.detail as { actionId: string; approverIds: string[] }).approverIds, [b.id, c.id]);
    assert.equal((exec.detail as { actionId: string }).actionId, id);
    assert.deepEqual((await actions(d.electionId)).map((x) => [x.action, x.actorId]), [
      ["action.propose", a.id], ["action.approve.denied", a.id], ["action.list.denied", voter.id], ["action.approve", b.id], ["action.approve", c.id],
    ]);
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/approve`, { token: c.token, body: {} })).body.code, "ACTION_ALREADY_DECIDED");
  });

  it("발의자를 승인자 수에 넣는 설정이면 다른 한 사람의 승인으로 실행된다", async () => {
    const { d, E } = await open({ rules: { revote: false, allowEarlyClose: true }, approvalRules: { EARLY_CLOSE: 2, countProposer: true } });
    const p = await ctx.call("POST", `${E}/close`, { token: b.token, body: { reason: "전원 투표 완료" } });
    assert.equal(p.body.action.requiredApprovals, 1);
    assert.equal(p.body.status, "OPEN");
    const ok = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: a.token, body: {} });
    assert.deepEqual({ status: ok.body.status, st: ok.body.action.status }, { status: "CLOSED", st: "EXECUTED" });
    assert.equal((await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.close" } })).actorId, b.id);
  });

  it("선거가 취소되면 그 선거에서 기다리던 승인 요청과 이의신청도 닫힌다", async () => {
    const { d, E } = await open({ rules: { revote: false, allowEarlyClose: true }, approvalRules: { EARLY_CLOSE: 2 } });
    const p = await ctx.call("POST", `${E}/close`, { token: a.token, body: { reason: "전원 투표 완료" } });
    assert.equal(p.body.action.status, "PENDING");
    const outsider = await ctx.login(sid(88));
    const req = await ctx.prisma.eligibilityRequest.create({ data: { electionId: d.electionId, userId: outsider.id, kind: "NOT_ON_ROSTER", reason: "명부에 없어요" } });
    const cancel = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "후보 사퇴" } });
    assert.equal(cancel.status, 200);
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "CANCELLED");
    assert.equal((await ctx.prisma.pendingAction.findUniqueOrThrow({ where: { id: p.body.action.id } })).status, "EXPIRED");
    const closed = await ctx.prisma.eligibilityRequest.findUniqueOrThrow({ where: { id: req.id } });
    assert.equal(closed.status, "REJECTED");
    assert.ok(closed.decidedAt);
    assert.equal((await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: b.token, body: {} })).body.code, "ACTION_ALREADY_DECIDED");
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.pending.close" } });
    assert.deepEqual(log.detail, { reason: "ELECTION_ENDED", actions: 1, requests: 1 });
  });

  it("한 사람이 반려하면 끝나고, 발의자는 요청을 거둘 수 있다", async () => {
    const { d, E } = await open({ approvalRules: { CANCEL: 2 } });
    const p = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "후보 사퇴" } });
    const id = p.body.action.id;
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/reject`, { token: b.token, body: {} })).status, 400, "반려에는 이유가 있어야 한다");
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/reject`, { token: a.token, body: { note: "x" } })).body.code, "SELF_APPROVAL");
    const rej = await ctx.call("POST", `${E}/actions/${id}/reject`, { token: b.token, body: { note: "사퇴서가 아직 접수되지 않았어요" } });
    assert.equal(rej.status, 200);
    assert.deepEqual({ status: rej.body.status, st: rej.body.action.status, note: rej.body.action.approvals[0].note }, { status: "OPEN", st: "REJECTED", note: "사퇴서가 아직 접수되지 않았어요" });
    assert.equal((await ctx.call("POST", `${E}/actions/${id}/approve`, { token: c.token, body: {} })).body.code, "ACTION_ALREADY_DECIDED");
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "FROZEN");

    // 다시 발의하고 거둔다
    const again = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "후보 사퇴" } });
    const id2 = again.body.action.id;
    assert.equal((await ctx.call("POST", `${E}/actions/${id2}/withdraw`, { token: b.token })).body.code, "NOT_PROPOSER");
    const w = await ctx.call("POST", `${E}/actions/${id2}/withdraw`, { token: a.token });
    assert.equal(w.body.action.status, "WITHDRAWN");
    assert.equal((await ctx.call("POST", `${E}/actions/${id2}/withdraw`, { token: a.token })).body.code, "ACTION_ALREADY_DECIDED");
    assert.deepEqual((await actions(d.electionId)).map((x) => x.action), ["action.propose", "action.reject.denied", "action.reject", "action.propose", "action.withdraw"]);
    // 남의 선거의 요청 id 로는 찾을 수 없다
    const other = await open();
    assert.equal((await ctx.call("POST", `${other.E}/actions/${id2}/approve`, { token: b.token, body: {} })).status, 404);
  });

  it("72시간 안에 승인이 모이지 않으면 만료되고, 새로 발의할 수 있다", async () => {
    const { d, E } = await open({ durationMs: 200 * HOUR, approvalRules: { CANCEL: 2 } });
    const p = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "x" } });
    await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: b.token, body: {} });
    ctx.clock.advance(72 * HOUR + 1000);
    const late = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: c.token, body: {} });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "ACTION_ALREADY_DECIDED");
    assert.equal((await ctx.call("GET", `${E}/actions`, { token: a.token })).body[0].status, "EXPIRED");
    const log = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "action.expire" } });
    assert.deepEqual(log.map((x) => [x.actorId, x.detail]), [[null, { actionId: p.body.action.id, kind: "CANCEL" }]]);
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "FROZEN");
    assert.equal((await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "x" } })).body.action.status, "PENDING");
    ctx.clock.set(new Date());
  });

  it("마지막 승인 때 조건을 다시 확인한다: 그사이 할 수 없게 된 요청은 실행되지 않고 남는다", async () => {
    const { d, election, E } = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true } }, approvalRules: { EXTEND: 2, countProposer: true } });
    const next = new Date((await closesAt(d.electionId)).getTime() + HOUR).toISOString();
    const p = await ctx.call("POST", `${E}/extend`, { token: a.token, body: { closesAt: next, reason: "투표율 미달" } });
    // 승인을 기다리는 동안 투표율이 기준을 넘었다
    for (const n of [1, 2]) assert.equal((await obtainToken(ctx, election, (await ctx.login(sid(n))).token)).res.status, 200);
    const r = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: b.token, body: {} });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "QUORUM_MET");
    const row = await ctx.prisma.pendingAction.findUniqueOrThrow({ where: { id: p.body.action.id }, include: { approvals: true } });
    assert.deepEqual({ status: row.status, approvals: row.approvals.length }, { status: "PENDING", approvals: 0 });
    assert.equal(await ctx.prisma.extension.count({ where: { electionId: d.electionId } }), 0);
  });

  it("미개표 종결·무효·참여 현황 열람도 승인을 거치고, 현황은 요청한 사람이 승인 뒤 24시간 동안만 본다", async () => {
    const { d, E } = await open({ rules: { revote: false, quorum: QUORUM }, approvalRules: { CLOSE_UNOPENED: 2, EXPORT_VOTER_LIST: 2, countProposer: true } });
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));

    // 승인 없이는 볼 수 없다
    const denied = await ctx.call("GET", `${E}/participation`, { token: b.token });
    assert.deepEqual({ status: denied.status, code: denied.body.code }, { status: 403, code: "APPROVAL_REQUIRED" });
    assert.equal((await ctx.call("POST", `${E}/participation/export`, { token: b.token, body: {} })).body.code, "APPROVAL_REQUIRED");
    const list = await ctx.call("POST", `${E}/voter-list`, { token: b.token, body: { reason: "세칙에 따른 확인" } });
    const lid = list.body.action.id;
    assert.equal(list.body.action.kind, "EXPORT_VOTER_LIST");
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: b.token })).body.code, "APPROVAL_REQUIRED", "승인이 끝나기 전");
    assert.equal((await ctx.call("POST", `${E}/actions/${lid}/approve`, { token: a.token, body: {} })).body.action.status, "EXECUTED");
    // 승인한 사람이 아니라 요청한 사람만 볼 수 있다
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: a.token })).body.code, "APPROVAL_REQUIRED");
    const seen = await ctx.call("GET", `${E}/participation`, { token: b.token });
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.counts, { electorate: 4, done: 0, pending: 4 });
    const left = new Date(seen.body.accessUntil).getTime() - ctx.clock.now().getTime();
    assert.ok(left <= 24 * HOUR && left > 24 * HOUR - 60_000, "승인 뒤 24시간");
    assert.equal((await ctx.call("POST", `${E}/participation/export`, { token: b.token, body: { filter: "done" } })).body.rows.length, 0);
    const trail = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: { startsWith: "participation." } }, orderBy: { seq: "asc" } });
    assert.deepEqual(trail.map((x) => x.action), [
      "participation.view.denied", "participation.view.denied", "participation.view.denied", "participation.access", "participation.view.denied", "participation.view", "participation.export",
    ]);
    assert.equal((trail[5].detail as { actionId: string }).actionId, lid);
    // 24시간이 지나면 다시 요청해야 한다
    const back = ctx.clock.now();
    ctx.clock.set(new Date(back.getTime() + 24 * HOUR + 1000));
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: b.token })).body.code, "APPROVAL_REQUIRED");
    ctx.clock.set(back);

    const end = await ctx.call("POST", `${E}/close-unopened`, { token: a.token, body: { reason: "개표 기준 미달" } });
    assert.equal(end.body.status, "CLOSED");
    assert.ok(!ctx.box.sealed.includes(d.electionId));
    const done = await ctx.call("POST", `${E}/actions/${end.body.action.id}/approve`, { token: c.token, body: {} });
    assert.equal(done.body.status, "CLOSED_UNOPENED");
    assert.ok(ctx.box.sealed.includes(d.electionId));
    ctx.clock.set(new Date());
  });

  it("명부를 볼 수 없는 사람(참관인)에게는 명부를 바꾸는 요청의 대상과 사유를 가린다", async () => {
    const { d, E } = await open({ approvalRules: { ROSTER_CHANGE_AFTER_FREEZE: 2, CANCEL: 2 } });
    const observer = await ctx.login(sid(820), "참관인");
    assert.equal((await ctx.call("POST", "/grants", { token: a.token, body: { userId: observer.id, role: "OBSERVER", resourceType: "ELECTION", resourceId: d.electionId } })).status, 201);
    const proposed = await ctx.call("POST", `${E}/electorate/exclude`, { token: a.token, body: { studentId: sid(2), reason: "징계로 선거권 정지" } });
    assert.equal(proposed.body.action.status, "PENDING");
    assert.deepEqual([proposed.body.action.redacted, proposed.body.action.reason, proposed.body.action.change.studentId], [false, "징계로 선거권 정지", sid(2)]);
    assert.equal((await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "일정 변경" } })).body.action.status, "PENDING");

    // 참관인은 명부를 볼 수 없다. 요청 목록에서도 누구에 관한 것인지, 왜인지는 보이지 않는다
    assert.equal((await ctx.call("GET", `${E}/electorate`, { token: observer.token })).status, 403);
    const seen = await ctx.call("GET", `${E}/actions`, { token: observer.token });
    assert.equal(seen.status, 200);
    assert.deepEqual(seen.body.map((x: { kind: string; reason: string; redacted: boolean; change: unknown; canDecide: boolean }) => [x.kind, x.reason, x.redacted, x.change, x.canDecide]), [
      ["ROSTER_CHANGE_AFTER_FREEZE", "", true, { op: "EXCLUDE", studentId: null, name: null, category: null, was: null, rosterLabel: null, categoryFilter: null }, false],
      ["CANCEL", "일정 변경", false, null, false], // 명부와 상관없는 요청의 사유는 그대로 보인다
    ]);
    assert.ok(!JSON.stringify(seen.body).includes(sid(2)));
    // 자격을 심사하는 사람은 전처럼 본다
    const full = (await ctx.call("GET", `${E}/actions`, { token: b.token })).body[0];
    assert.deepEqual([full.redacted, full.reason, full.change.studentId, full.canDecide], [false, "징계로 선거권 정지", sid(2), true]);
    const inbox = (await ctx.call("GET", "/pending-actions", { token: b.token })).body.find((x: { id: string }) => x.id === proposed.body.action.id);
    assert.deepEqual([inbox.redacted, inbox.change.studentId], [false, sid(2)]);
  });

  it("확정한 뒤에 새로 받은 권한으로는 승인도 반려도 할 수 없다: 발의자가 승인할 사람을 세워 수를 채울 수 없다", async () => {
    // 확정 전에 이 선거의 관리자로 세운 사람은 승인할 수 있다
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, approvalRules: { CANCEL: 3 } });
    const E = `/elections/${d.electionId}`;
    const onElection = (userId: string) => ctx.call("POST", "/grants", { token: a.token, body: { userId, role: "ELECTION_ADMIN", resourceType: "ELECTION", resourceId: d.electionId } });
    const early = await ctx.login(sid(810), "확정 전 관리자");
    assert.equal((await onElection(early.id)).status, 201);
    await freeze(ctx, org, d);

    const p = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "개인 사정" } });
    assert.equal(p.status, 200);
    const id = p.body.action.id;
    assert.equal(p.body.action.requiredApprovals, 3);

    // 발의한 사람이 승인할 사람 셋을 새로 세운다
    const late = await Promise.all([811, 812, 813].map((n) => ctx.login(sid(n), `새 관리자 ${n}`)));
    for (const u of late) assert.equal((await onElection(u.id)).status, 201);
    for (const u of late) {
      for (const verb of ["approve", "reject"]) {
        const r = await ctx.call("POST", `${E}/actions/${id}/${verb}`, { token: u.token, body: { note: "x" } });
        assert.equal(r.status, 403, verb);
        assert.equal(r.body.code, "APPROVER_NOT_STANDING");
      }
      // 요청은 보이지만 처리할 수 없다고 나온다
      assert.deepEqual((await ctx.call("GET", `${E}/actions`, { token: u.token })).body.map((x: { id: string; canDecide: boolean }) => [x.id, x.canDecide]), [[id, false]]);
      assert.deepEqual((await ctx.call("GET", "/pending-actions", { token: u.token })).body.map((x: { id: string; canDecide: boolean }) => [x.id, x.canDecide]), [[id, false]]);
    }
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "FROZEN", "취소되지 않았다");
    const denied = (await actions(d.electionId)).filter((x) => x.action.endsWith(".denied"));
    assert.equal(denied.length, 6);
    assert.ok(denied.every((x) => (x.detail as { reason: string }).reason === "NOT_STANDING"));

    // 확정할 때부터 권한이 있던 세 사람이 승인하면 실행된다
    for (const u of [b, c]) assert.equal((await ctx.call("POST", `${E}/actions/${id}/approve`, { token: u.token, body: {} })).body.action.status, "PENDING");
    const done = await ctx.call("POST", `${E}/actions/${id}/approve`, { token: early.token, body: {} });
    assert.deepEqual({ st: done.body.action.status, status: done.body.status }, { st: "EXECUTED", status: "CANCELLED" });
  });

  it("초안을 버리는 데에는 승인을 걸지 않고, 승인자 수는 확정 뒤에 바꿀 수 없다", async () => {
    const d = await setupDraft(ctx, org, { approvalRules: { CANCEL: 3 } });
    const E = `/elections/${d.electionId}`;
    assert.deepEqual((await ctx.call("GET", `${E}/admin`, { token: a.token })).body.approvalRules, { CANCEL: 3 });
    assert.equal((await ctx.call("PATCH", E, { token: a.token, body: { approvalRules: { CANCEL: 2, EXTEND: 2 } } })).status, 200);
    assert.deepEqual((await ctx.call("GET", `${E}/admin`, { token: a.token })).body.approvalRules, { CANCEL: 2, EXTEND: 2 });
    const frozen = await open({ approvalRules: { CANCEL: 2 } });
    assert.equal((await ctx.call("PATCH", frozen.E, { token: a.token, body: { approvalRules: {} } })).body.code, "ELECTION_NOT_DRAFT");
    const freezeLog = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: frozen.d.electionId, action: "election.freeze" } });
    assert.deepEqual((freezeLog.detail as { approvalRules: unknown }).approvalRules, { CANCEL: 2 });
    const r = await ctx.call("POST", `${E}/cancel`, { token: a.token, body: { reason: "잘못 만듦" } });
    assert.deepEqual({ status: r.body.status, action: r.body.action }, { status: "CANCELLED", action: null });
  });
});
