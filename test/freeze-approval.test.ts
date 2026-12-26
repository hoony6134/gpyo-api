import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { trusteeKeygen } from "gpyo-crypto";
import { type Ctx, type Draft, member, type Org, runKeygen, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("선거 확정의 다자 승인", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  let b: { token: string; id: string };
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
    b = await member(ctx, org, 801);
  });
  after(() => ctx.close());

  const submitKey = (d: Draft, i: number) =>
    ctx.call("POST", `/elections/${d.electionId}/trustees/me/key`, { token: d.trustees[i].token, body: trusteeKeygen(d.electionId, i).pub });
  /** 위원의 키까지 모두 낸 초안. 확정에 다른 관리자 한 명의 승인이 필요하다. */
  const ready = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, approvalRules: { FREEZE: 2, countProposer: true }, ...o });
    if (!o.threshold) for (const i of d.trustees.keys()) assert.equal((await submitKey(d, i)).status, 200);
    return { d, E: `/elections/${d.electionId}` };
  };
  const propose = async (E: string) => {
    const p = await ctx.call("POST", `${E}/freeze`, { token: t, body: { reason: "설정을 확인했습니다." } });
    assert.equal(p.status, 200, JSON.stringify(p.body));
    assert.equal(p.body.action.status, "PENDING");
    return p.body.action.id as string;
  };
  const approve = (E: string, id: string, token = b.token) => ctx.call("POST", `${E}/actions/${id}/approve`, { token, body: {} });
  const statusOf = async (id: string) => (await ctx.prisma.pendingAction.findUniqueOrThrow({ where: { id } })).status;

  it("승인자 수를 정하지 않은 초안은 본문 없이 불러도 바로 확정된다", async () => {
    const { d, E } = await ready({ approvalRules: {} });
    const r = await ctx.call("POST", `${E}/freeze`, { token: t });
    assert.deepEqual(r.body, { id: d.electionId, status: "FROZEN", action: null });
  });

  it("승인이 모이기 전에는 아무것도 굳지 않고, 모이면 그때 명부를 뜨고 투표함에 등록한다", async () => {
    const { d, E } = await ready();
    const id = await propose(E);
    const before = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.deepEqual([before.status, before.frozenAt, before.electionJson], ["DRAFT", null, null]);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 0);
    assert.ok(!ctx.box.registered.has(d.electionId));
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: b.token })).body.code, "ACTION_PENDING");
    assert.equal((await approve(E, id, t)).body.code, "SELF_APPROVAL");
    // 확정할 권한이 없는 사람은 승인할 수 없다
    const reviewer = await member(ctx, org, 802, "ELIGIBILITY_REVIEWER");
    assert.equal((await approve(E, id, reviewer.token)).status, 403);
    assert.ok((await ctx.call("GET", "/pending-actions", { token: b.token })).body.some((x: { id: string; canDecide: boolean; kind: string }) => x.id === id && x.canDecide && x.kind === "FREEZE"));

    const ok = await approve(E, id);
    assert.deepEqual({ status: ok.body.status, st: ok.body.action.status }, { status: "FROZEN", st: "EXECUTED" });
    assert.ok(ctx.box.registered.has(d.electionId));
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 4);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.freeze" } });
    const detail = log.detail as { actionId: string; approverIds: string[]; reason: string };
    assert.deepEqual([log.actorId, detail.actionId, detail.approverIds, detail.reason], [org.orgAdmin.id, id, [b.id], "설정을 확인했습니다."]);
  });

  it("확정할 수 없는 초안은 요청할 수 없고, 실행할 때 투표함이 실패하면 요청이 그대로 남는다", async () => {
    const noKeys = await setupDraft(ctx, org, { count: 4, trustees: 2, approvalRules: { FREEZE: 2 } });
    assert.equal((await ctx.call("POST", `/elections/${noKeys.electionId}/freeze`, { token: t })).body.code, "TRUSTEE_KEYS_MISSING");
    assert.equal(await ctx.prisma.pendingAction.count({ where: { electionId: noKeys.electionId } }), 0);

    const { d, E } = await ready();
    const id = await propose(E);
    ctx.box.failNextRegister = true;
    assert.equal((await approve(E, id)).body.code, "BOX_UNAVAILABLE");
    assert.equal(await statusOf(id), "PENDING");
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "DRAFT");
    assert.equal((await approve(E, id)).body.status, "FROZEN", "다시 승인하면 된다");
  });

  it("실행할 때 다시 확인한다: 그사이 종료 시각이 지났으면 확정하지 않는다", async () => {
    const { E } = await ready({ durationMs: HOUR });
    const id = await propose(E);
    ctx.clock.advance(3 * HOUR);
    assert.equal((await approve(E, id)).body.code, "ELECTION_WINDOW_PAST");
    ctx.clock.set(new Date());
  });

  it("기다리는 동안 초안이 바뀌면 요청은 만료된다: 설정, 위원, 위원의 키, 명부", async () => {
    const changes: [string, (d: Draft, E: string) => Promise<{ status: number }>][] = [
      ["설정", (_, E) => ctx.call("PATCH", E, { token: t, body: { title: "다른 제목" } })],
      ["위원", async (d, E) => ctx.call("PUT", `${E}/trustees`, { token: t, body: { userIds: [d.trustees[0].id, (await ctx.login(sid(950))).id] } })],
      ["위원의 키", (d) => submitKey(d, 0)],
      ["명부", (_, E) => ctx.call("POST", `${E}/electorate`, { token: t, body: { op: "RETAKE" } })],
    ];
    for (const [what, change] of changes) {
      const { d, E } = await ready();
      const id = await propose(E);
      assert.equal((await change(d, E)).status, 200, what);
      assert.equal(await statusOf(id), "EXPIRED", what);
      assert.equal((await approve(E, id)).body.code, "ACTION_ALREADY_DECIDED", what);
      const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "action.expire" } });
      assert.deepEqual(log.detail, { actionId: id, kind: "FREEZE", reason: "DRAFT_CHANGED" });
    }
    // 위원 명단을 같은 값으로 다시 보내면 바뀐 것이 없다
    const { d, E } = await ready();
    const id = await propose(E);
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: t, body: { userIds: d.trustees.map((x) => x.id) } })).status, 200);
    assert.equal(await statusOf(id), "PENDING");
  });

  it("문턱 방식: 키 절차를 다시 시작하면 요청이 만료된다", async () => {
    const { d, E } = await ready({ trustees: 3, threshold: 2 });
    await runKeygen(ctx, d);
    const id = await propose(E);
    assert.equal((await ctx.call("POST", `${E}/keygen/restart`, { token: t })).status, 200);
    assert.equal(await statusOf(id), "EXPIRED");
  });

  it("초안의 승인 수를 낮추면 혼자 확정할 수 있지만, 낮춘 사실이 감사 기록에 남는다", async () => {
    const { d, E } = await ready();
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { approvalRules: { FREEZE: 1 } } })).status, 200);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.edit" } });
    assert.deepEqual((log.detail as { freezeApprovals: unknown }).freezeApprovals, { from: 1, to: 0 });
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).body.status, "FROZEN");
  });

  it("기다리는 요청이 있는 초안도 파기할 수 있다", async () => {
    const { d, E } = await ready();
    await propose(E);
    assert.equal((await ctx.call("DELETE", E, { token: t })).status, 200);
    assert.equal(await ctx.prisma.pendingAction.count({ where: { electionId: d.electionId } }), 0);
  });
});
