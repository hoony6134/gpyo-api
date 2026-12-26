import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ElectionJson } from "gpyo-crypto";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("이의신청과 수동 승인", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  /** 투표 중인 선거. 선거인은 sid(1)..sid(count) */
  const open = async (o: Parameters<typeof setupDraft>[2] = {}): Promise<{ d: Draft; election: ElectionJson; base: string }> => {
    const d = await setupDraft(ctx, org, { trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    return { d, election, base: `/elections/${d.electionId}/eligibility-requests` };
  };
  const audits = (electionId: string, action: string) =>
    ctx.prisma.auditLog.findMany({ where: { resourceId: electionId, action }, orderBy: { seq: "asc" } });
  const reviewer = (o: Org) => o.orgAdmin.token;

  it("명부에 없는 사람이 신청하고 자기 상태를 본다", async () => {
    const { d, base } = await open();
    const outsider = await ctx.login(sid(101), "박신청");

    const before = await ctx.call("GET", `${base}/me`, { token: outsider.token });
    assert.equal(before.status, 200);
    assert.deepEqual(
      { eligible: before.body.eligible, canRequest: before.body.canRequest, blockedBy: before.body.blockedBy, request: before.body.request, title: before.body.electionTitle, status: before.body.status },
      { eligible: false, canRequest: true, blockedBy: null, request: null, title: "제16대 G하우스장 선거", status: "OPEN" },
    );

    const filed = await ctx.call("POST", base, { token: outsider.token, body: { reason: "  지난주에 입사했어요  " } });
    assert.equal(filed.status, 201);
    assert.deepEqual(
      { kind: filed.body.kind, reason: filed.body.reason, status: filed.body.status, note: filed.body.note, decidedAt: filed.body.decidedAt },
      { kind: "NOT_ON_ROSTER", reason: "지난주에 입사했어요", status: "PENDING", note: null, decidedAt: null },
    );

    const mine = await ctx.call("GET", `${base}/me`, { token: outsider.token });
    assert.equal(mine.body.request.id, filed.body.id);
    assert.deepEqual({ canRequest: mine.body.canRequest, blockedBy: mine.body.blockedBy }, { canRequest: false, blockedBy: "REQUEST_PENDING" });

    const log = await audits(d.electionId, "eligibility.request");
    assert.equal(log.length, 1);
    assert.equal(log[0].actorId, outsider.id);
    assert.deepEqual(log[0].detail, { requestId: filed.body.id, kind: "NOT_ON_ROSTER" });
    assert.ok(!JSON.stringify(log[0].detail).includes("입사"), "사유는 감사 로그에 적지 않는다");
    assert.equal((await ctx.call("GET", `${base}/me`)).status, 401);
    assert.equal((await ctx.call("POST", base, { body: { reason: "x" } })).status, 401);
  });

  it("사유는 1–500자여야 하고, 유형은 정해진 값만 받는다", async () => {
    const { base } = await open();
    const t = (await ctx.login(sid(102))).token;
    for (const body of [{}, { reason: "" }, { reason: "   " }, { reason: "가".repeat(501) }, { reason: 3 }, { reason: "x", kind: "REISSUE_TOKEN" }, { reason: "x", extra: 1 }]) {
      const r = await ctx.call("POST", base, { token: t, body });
      assert.equal(r.status, 400, JSON.stringify(body));
      assert.equal(r.body.code, "VALIDATION_FAILED");
    }
    const ok = await ctx.call("POST", base, { token: t, body: { reason: "가".repeat(500), kind: "WRONG_CATEGORY" } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.kind, "WRONG_CATEGORY");
    assert.equal(ok.body.reason.length, 500);
  });

  it("대기 중인 신청이 있으면 또 낼 수 없고, 선거인은 낼 수 없다", async () => {
    const { base } = await open();
    const t = (await ctx.login(sid(103))).token;
    assert.equal((await ctx.call("POST", base, { token: t, body: { reason: "첫 신청" } })).status, 201);
    const dup = await ctx.call("POST", base, { token: t, body: { reason: "두 번째" } });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "REQUEST_PENDING");
    // 동시에 두 번 눌러도 하나만 들어간다
    const t2 = (await ctx.login(sid(104))).token;
    const both = await Promise.all([1, 2, 3].map(() => ctx.call("POST", base, { token: t2, body: { reason: "동시" } })));
    assert.deepEqual(both.map((r) => r.status).sort(), [201, 409, 409]);

    const elector = await ctx.call("POST", base, { token: (await ctx.login(sid(1))).token, body: { reason: "이미 있어요" } });
    assert.equal(elector.status, 409);
    assert.equal(elector.body.code, "ALREADY_ELIGIBLE");
    assert.equal((await ctx.call("POST", "/elections/nope/eligibility-requests", { token: t, body: { reason: "x" } })).status, 404);
  });

  it("권한이 없으면 목록을 보거나 처리할 수 없고, 거부는 기록된다", async () => {
    const { d, base } = await open();
    const applicant = await ctx.login(sid(105), "박신청");
    const filed = await ctx.call("POST", base, { token: applicant.token, body: { reason: "넣어 주세요" } });
    const nobody = await ctx.login(sid(106));
    const rosterManager = await ctx.login(sid(107));
    await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: rosterManager.id, role: "ROSTER_MANAGER", resourceType: "ORGANIZATION", resourceId: org.orgId } });

    for (const who of [nobody, applicant, rosterManager, org.admin]) {
      assert.equal((await ctx.call("GET", base, { token: who.token })).status, 403);
      assert.equal((await ctx.call("POST", `${base}/${filed.body.id}/approve`, { token: who.token, body: {} })).status, 403);
      assert.equal((await ctx.call("POST", `${base}/${filed.body.id}/reject`, { token: who.token, body: { note: "안 돼요" } })).status, 403);
      assert.deepEqual((await ctx.call("GET", "/eligibility-requests", { token: who.token })).body, [], "권한이 닿는 선거가 없으면 빈 목록");
    }
    assert.equal((await ctx.call("GET", base)).status, 401);
    assert.equal((await audits(d.electionId, "eligibility.review.denied")).length, 12);
    assert.equal((await ctx.prisma.eligibilityRequest.findUniqueOrThrow({ where: { id: filed.body.id } })).status, "PENDING");
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 5);

    // 이 선거 하나에만 심사 역할을 받은 사람은 볼 수 있다
    const scoped = await ctx.login(sid(108), "심사자");
    const g = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: scoped.id, role: "ELIGIBILITY_REVIEWER", resourceType: "ELECTION", resourceId: d.electionId } });
    assert.equal(g.status, 201);
    const list = await ctx.call("GET", base, { token: scoped.token });
    assert.equal(list.status, 200);
    assert.deepEqual(list.body.map((r: { id: string }) => r.id), [filed.body.id]);
    assert.deepEqual(list.body[0].applicant, { name: "박신청", studentId: sid(105), email: `s${sid(105)}@gm.gist.ac.kr` });
    const inbox = await ctx.call("GET", "/eligibility-requests", { token: scoped.token });
    assert.deepEqual(inbox.body.map((r: { id: string }) => r.id), [filed.body.id], "다른 선거의 신청은 보이지 않는다");
  });

  it("승인하면 명부에 들어가 투표권을 받을 수 있고, 선거인 수가 어디서나 같이 바뀐다", async () => {
    const { d, election, base } = await open({ count: 40, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10 });
    const applicant = await ctx.login(sid(110), "박신청");
    const denied = await obtainToken(ctx, election, applicant.token);
    assert.equal(denied.res.status, 403);
    assert.equal(denied.res.body.code, "NOT_ELIGIBLE");
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}/turnout`)).body.electorate, 40);

    const filed = await ctx.call("POST", base, { token: applicant.token, body: { reason: "중도 입사", kind: "OTHER" } });
    const list = await ctx.call("GET", base, { token: reviewer(org) });
    assert.deepEqual(
      { status: list.body[0].status, approvable: list.body[0].approvable, mine: list.body[0].mine, title: list.body[0].electionTitle, es: list.body[0].electionStatus },
      { status: "PENDING", approvable: true, mine: false, title: "제16대 G하우스장 선거", es: "OPEN" },
    );

    const ok = await ctx.call("POST", `${base}/${filed.body.id}/approve`, { token: reviewer(org), body: { note: " 입사 확인했어요 " } });
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body, { id: filed.body.id, status: "APPROVED", electorate: 41 });

    const entry = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(110) } } });
    assert.deepEqual(
      { source: entry.source, userId: entry.userId, name: entry.name, issued: entry.tokenIssuedAt },
      { source: "APPROVAL", userId: applicant.id, name: "박신청", issued: null },
    );

    // 신청자에게 보이는 상태
    const mine = await ctx.call("GET", `${base}/me`, { token: applicant.token });
    assert.deepEqual(
      { eligible: mine.body.eligible, status: mine.body.request.status, note: mine.body.request.note, blockedBy: mine.body.blockedBy },
      { eligible: true, status: "APPROVED", note: "입사 확인했어요", blockedBy: "ALREADY_ELIGIBLE" },
    );
    assert.ok(mine.body.request.decidedAt);
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}`, { token: applicant.token })).body.me.eligible, true);

    // 선거인 수: 진행 현황, (주기 안이라 다시 세지 않은) 투표율 페이지, 공개 요약이 모두 41
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}/admin`, { token: reviewer(org) })).body.electorate, 41);
    const turnout = await ctx.call("GET", `/elections/${d.electionId}/turnout`);
    assert.deepEqual({ electorate: turnout.body.electorate, voted: turnout.body.voted }, { electorate: 41, voted: 0 });
    assert.deepEqual((await ctx.call("GET", `${base}/summary`)).body, { approved: 1, rejected: 0, closed: 0, pending: 0, approvedByKind: { OTHER: 1 }, electorate: 41 });

    // 투표권 발급
    const issued = await obtainToken(ctx, election, applicant.token);
    assert.equal(issued.res.status, 200);
    assert.ok(issued.signature);
    assert.equal((await obtainToken(ctx, election, applicant.token)).res.body.code, "TOKEN_ALREADY_ISSUED");

    // 처리 기록과 감사 로그
    const req = await ctx.prisma.eligibilityRequest.findUniqueOrThrow({ where: { id: filed.body.id }, include: { action: { include: { approvals: true } } } });
    assert.deepEqual(
      { kind: req.action!.kind, status: req.action!.status, proposer: req.action!.proposerId, approver: req.action!.approvals[0].approverId, approve: req.action!.approvals[0].approve },
      { kind: "MANUAL_APPROVAL", status: "EXECUTED", proposer: applicant.id, approver: org.orgAdmin.id, approve: true },
    );
    const log = await audits(d.electionId, "eligibility.approve");
    assert.equal(log.length, 1);
    assert.equal(log[0].actorId, org.orgAdmin.id);
    assert.deepEqual(log[0].detail, {
      requestId: filed.body.id, actionId: req.actionId, kind: "OTHER", entryId: entry.id, source: "APPROVAL", electorateBefore: 40, electorate: 41,
    });
    assert.ok(!JSON.stringify(log[0].detail).includes(sid(110)), "학번은 감사 로그에 적지 않는다");
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);

    // 두 번 처리할 수 없다
    const again = await ctx.call("POST", `${base}/${filed.body.id}/reject`, { token: reviewer(org), body: { note: "취소" } });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "REQUEST_ALREADY_DECIDED");
    assert.equal((await ctx.call("POST", `${base}/nope/approve`, { token: reviewer(org), body: {} })).status, 404);

    // 집계 결과의 선거인 수도 41
    ctx.clock.advance(10 * HOUR);
    try {
      ctx.box.cast(d.electionId, issued.token, issued.signature!, [0, 0]);
      ctx.box.decrypt(d.electionId, d.trustees.map((t) => t.x!));
      assert.equal((await ctx.call("POST", `/elections/${d.electionId}/tally`, { token: reviewer(org) })).status, 200);
      assert.equal((await ctx.call("POST", `/elections/${d.electionId}/publish`, { token: reviewer(org) })).status, 200);
      const result = await ctx.call("GET", `/elections/${d.electionId}/result`);
      assert.deepEqual({ electorate: result.body.electorate, issued: result.body.issued }, { electorate: 41, issued: 1 });
    } finally {
      ctx.clock.advance(-10 * HOUR);
    }
  });

  it("반려하면 사유가 신청자에게 보이고, 다시 신청할 수 있다 (선거마다 3번까지)", async () => {
    const { d, election, base } = await open();
    const applicant = await ctx.login(sid(120));
    const first = await ctx.call("POST", base, { token: applicant.token, body: { reason: "넣어 주세요" } });
    for (const body of [{}, { note: "" }, { note: "  " }]) {
      assert.equal((await ctx.call("POST", `${base}/${first.body.id}/reject`, { token: reviewer(org), body })).status, 400, "반려에는 사유가 필요하다");
    }
    const no = await ctx.call("POST", `${base}/${first.body.id}/reject`, { token: reviewer(org), body: { note: "이 하우스 거주자가 아니에요" } });
    assert.deepEqual(no.body, { id: first.body.id, status: "REJECTED" });

    const mine = await ctx.call("GET", `${base}/me`, { token: applicant.token });
    assert.deepEqual(
      { eligible: mine.body.eligible, status: mine.body.request.status, note: mine.body.request.note, canRequest: mine.body.canRequest },
      { eligible: false, status: "REJECTED", note: "이 하우스 거주자가 아니에요", canRequest: true },
    );
    assert.equal((await obtainToken(ctx, election, applicant.token)).res.status, 403);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 5);
    const log = await audits(d.electionId, "eligibility.reject");
    assert.equal(log.length, 1);
    assert.equal((log[0].detail as { requestId: string }).requestId, first.body.id);

    for (let i = 0; i < 2; i++) {
      const r = await ctx.call("POST", base, { token: applicant.token, body: { reason: `다시 ${i}` } });
      assert.equal(r.status, 201);
      await ctx.call("POST", `${base}/${r.body.id}/reject`, { token: reviewer(org), body: { note: "같은 이유예요" } });
    }
    const fourth = await ctx.call("POST", base, { token: applicant.token, body: { reason: "네 번째" } });
    assert.equal(fourth.status, 409);
    assert.equal(fourth.body.code, "REQUEST_LIMIT");
    assert.deepEqual((await ctx.call("GET", `${base}/summary`)).body, { approved: 0, rejected: 3, closed: 0, pending: 0, approvedByKind: {}, electorate: 5 });

    // 심사함: 대기 중인 것이 먼저, 처리한 것은 최근 순
    const inbox = await ctx.call("GET", base, { token: reviewer(org) });
    assert.deepEqual(inbox.body.map((r: { status: string }) => r.status), ["REJECTED", "REJECTED", "REJECTED"]);
    assert.equal(inbox.body[0].reason, "다시 1");
    assert.equal(inbox.body[0].decidedBy, "조직관리자");
  });

  it("자기 신청은 스스로 처리할 수 없다", async () => {
    const { d, base } = await open();
    const mine = await ctx.call("POST", base, { token: org.orgAdmin.token, body: { reason: "관리자인데 명부에 없어요" } });
    assert.equal(mine.status, 201);
    const list = await ctx.call("GET", base, { token: org.orgAdmin.token });
    assert.deepEqual({ mine: list.body[0].mine, approvable: list.body[0].approvable }, { mine: true, approvable: false });
    for (const [verb, body] of [["approve", {}], ["reject", { note: "철회" }]] as const) {
      const r = await ctx.call("POST", `${base}/${mine.body.id}/${verb}`, { token: org.orgAdmin.token, body });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "SELF_REVIEW");
    }
    assert.equal((await audits(d.electionId, "eligibility.approve.denied")).length, 1);
    assert.equal((await audits(d.electionId, "eligibility.reject.denied")).length, 1);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 5);
  });

  it("기간: 확정 전에는 신청할 수 없고, 투표 전에는 승인할 수 있고, 투표가 끝나면 승인할 수 없다", async () => {
    // 확정 전
    const draft = await setupDraft(ctx, org, { trustees: 2 });
    const applicant = await ctx.login(sid(130));
    const early = await ctx.call("POST", `/elections/${draft.electionId}/eligibility-requests`, { token: applicant.token, body: { reason: "미리" } });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "ELECTION_NOT_FROZEN");
    const state = await ctx.call("GET", `/elections/${draft.electionId}/eligibility-requests/me`, { token: applicant.token });
    assert.deepEqual({ title: state.body.electionTitle, blockedBy: state.body.blockedBy }, { title: null, blockedBy: "ELECTION_NOT_FROZEN" });
    assert.equal((await ctx.call("GET", `/elections/${draft.electionId}/eligibility-requests/summary`)).status, 404);

    // 확정했고 투표 시작 전: 신청·승인 모두 된다
    const election = await freeze(ctx, org, draft);
    const base = `/elections/${draft.electionId}/eligibility-requests`;
    const a = await ctx.call("POST", base, { token: applicant.token, body: { reason: "투표 전" } });
    assert.equal(a.status, 201);
    assert.equal((await ctx.call("POST", `${base}/${a.body.id}/approve`, { token: reviewer(org), body: {} })).body.electorate, 6);
    assert.equal((await ctx.call("GET", `${base}/me`, { token: applicant.token })).body.request.note, null, "사유 없이 승인하면 note 는 null");

    // 투표 중에 낸 신청이 마감까지 처리되지 않았다
    const late = await ctx.login(sid(131));
    ctx.clock.advance(2 * HOUR);
    const b = await ctx.call("POST", base, { token: late.token, body: { reason: "투표 중" } });
    assert.equal(b.status, 201);
    ctx.clock.advance(24 * HOUR);
    try {
      const closed = await ctx.call("POST", base, { token: (await ctx.login(sid(132))).token, body: { reason: "끝난 뒤" } });
      assert.equal(closed.status, 409);
      assert.equal(closed.body.code, "REQUESTS_CLOSED");
      assert.equal((await ctx.call("GET", base, { token: reviewer(org) })).body[0].approvable, false);
      const tooLate = await ctx.call("POST", `${base}/${b.body.id}/approve`, { token: reviewer(org), body: {} });
      assert.equal(tooLate.status, 409);
      assert.equal(tooLate.body.code, "APPROVAL_CLOSED");
      assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: draft.electionId } }), 6, "마감 뒤에는 선거인 수가 바뀌지 않는다");
      assert.equal((await obtainToken(ctx, election, late.token)).res.status, 403);
      // 반려로 정리할 수는 있다
      const rejected = await ctx.call("POST", `${base}/${b.body.id}/reject`, { token: reviewer(org), body: { note: "투표가 끝났어요" } });
      assert.equal(rejected.status, 200);
      assert.equal((await ctx.call("GET", `${base}/me`, { token: late.token })).body.blockedBy, "REQUESTS_CLOSED");
    } finally {
      ctx.clock.advance(-26 * HOUR);
    }
  });

  it("분류로 거른 선거에서는 승인된 사람이 그 분류로 들어간다", async () => {
    const { d, base } = await open({
      members: [{ studentId: sid(1), name: "김지스트", category: "G" }, { studentId: sid(2), name: "이지스트", category: "S" }],
      categoryFilter: "G",
    });
    const other = await ctx.login(sid(2), "이지스트");
    const r = await ctx.call("POST", base, { token: other.token, body: { reason: "G하우스로 옮겼어요", kind: "WRONG_CATEGORY" } });
    assert.equal(r.status, 201);
    assert.equal((await ctx.call("POST", `${base}/${r.body.id}/approve`, { token: reviewer(org), body: {} })).status, 200);
    const entry = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(2) } } });
    assert.deepEqual({ category: entry.category, source: entry.source }, { category: "G", source: "APPROVAL" });
  });
});
