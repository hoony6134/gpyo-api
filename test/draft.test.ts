import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { trusteeKeygen } from "gpyo-crypto";
import { milestoneProgress, parseMilestones } from "../src/elections/status.js";
import { type Ctx, type Draft, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("초안 파기와 위원 다시 지정", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  const E = (d: Draft) => `/elections/${d.electionId}`;
  const submitKey = async (d: Draft, i: number, index = i) => {
    const r = await ctx.call("POST", `${E(d)}/trustees/me/key`, { token: d.trustees[i].token, body: trusteeKeygen(d.electionId, index).pub });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const left = async (d: Draft) => {
    const where = { electionId: d.electionId };
    const [election, contests, options, trustees, entries, actions] = await Promise.all([
      ctx.prisma.election.count({ where: { id: d.electionId } }),
      ctx.prisma.contest.count({ where }),
      ctx.prisma.option.count({ where: { contest: where } }),
      ctx.prisma.trustee.count({ where }),
      ctx.prisma.electorateEntry.count({ where }),
      ctx.prisma.pendingAction.count({ where }),
    ]);
    return { election, contests, options, trustees, entries, actions };
  };

  it("위원이 키를 내기 전의 초안도 고치고 파기할 수 있다", async () => {
    const d = await setupDraft(ctx, org, { count: 4 });
    assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { title: "고친 제목" } })).status, 200);
    const r = await ctx.call("DELETE", E(d), { token: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(
      { deleted: r.body.deleted, contests: r.body.contests, options: r.body.options, trustees: r.body.trustees, trusteeKeys: r.body.trusteeKeys },
      { deleted: true, contests: 2, options: 5, trustees: 2, trusteeKeys: 0 },
    );
    assert.deepEqual(await left(d), { election: 0, contests: 0, options: 0, trustees: 0, entries: 0, actions: 0 });
    assert.equal((await ctx.call("GET", E(d), { token: t })).status, 404);
    assert.equal((await ctx.call("DELETE", E(d), { token: t })).status, 404);
    assert.equal(ctx.box.registered.has(d.electionId), false, "초안은 투표함에 등록된 적이 없다");
  });

  it("키를 낸 뒤에도 파기할 수 있고, 미리 뜬 명부와 이 선거에만 건 권한까지 함께 정리한다", async () => {
    const d = await setupDraft(ctx, org, { count: 6 });
    await submitKey(d, 0);
    await submitKey(d, 1);
    assert.equal((await ctx.call("POST", `${E(d)}/electorate`, { token: t, body: { op: "RETAKE" } })).body.electorate, 6);
    const helper = await ctx.login(sid(700), "참관인");
    const grant = await ctx.call("POST", "/grants", { token: t, body: { userId: helper.id, role: "OBSERVER", resourceType: "ELECTION", resourceId: d.electionId } });
    assert.equal(grant.status, 201);
    // 위원이 계정 보관함에 맡겨 둔 비밀키 암호문도 초안과 함께 사라져야 한다
    const seat = await ctx.prisma.trustee.findFirstOrThrow({ where: { electionId: d.electionId, index: 0 } });
    await ctx.prisma.trusteeKeyEscrow.create({
      data: { trusteeId: seat.id, userId: seat.userId, electionId: d.electionId, publicKey: seat.publicKey!, phraseWrap: { v: 1, epk: "00", iv: "00", ct: "00" } },
    });

    const r = await ctx.call("DELETE", E(d), { token: t });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(
      { trustees: r.body.trustees, trusteeKeys: r.body.trusteeKeys, keyEscrows: r.body.keyEscrows, electorateEntries: r.body.electorateEntries, revokedGrants: r.body.revokedGrants },
      { trustees: 2, trusteeKeys: 2, keyEscrows: 1, electorateEntries: 6, revokedGrants: 1 },
    );
    assert.equal(await ctx.prisma.trusteeKeyEscrow.count({ where: { electionId: d.electionId } }), 0);
    assert.deepEqual(await left(d), { election: 0, contests: 0, options: 0, trustees: 0, entries: 0, actions: 0 });
    assert.notEqual((await ctx.prisma.grant.findUniqueOrThrow({ where: { id: grant.body.id } })).revokedAt, null);
    assert.equal((await ctx.call("GET", "/elections", { token: helper.token })).body.some((x: { id: string }) => x.id === d.electionId), false);

    // 감사 로그에는 수와 id 만 남는다
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "election.delete", resourceId: d.electionId } });
    assert.equal(log.actorId, org.orgAdmin.id);
    assert.deepEqual(log.detail, {
      orgId: org.orgId, options: 5, contests: 2, trustees: 2, trusteeKeys: 2, keyEscrows: 1, electorateEntries: 6, pendingActions: 0, approvals: 0, eligibilityRequests: 0, revokedGrants: 1,
    });
    assert.doesNotMatch(JSON.stringify(log.detail), /김지스트|20255/);
  });

  it("확정한 선거는 파기할 수 없고, 권한이 없는 사람도 할 수 없다", async () => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2 });
    const observer = await member(ctx, org, 710, "OBSERVER");
    const reviewer = await member(ctx, org, 711, "ELIGIBILITY_REVIEWER");
    for (const who of [observer, reviewer, d.trustees[0], await ctx.login(sid(1))]) {
      assert.equal((await ctx.call("DELETE", E(d), { token: who.token })).status, 403);
    }
    assert.equal((await ctx.call("DELETE", E(d))).status, 401);
    assert.equal((await left(d)).election, 1);

    await freeze(ctx, org, d);
    const r = await ctx.call("DELETE", E(d), { token: t });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_DRAFT");
    assert.equal((await left(d)).election, 1);
    assert.equal(ctx.box.registered.has(d.electionId), true);
  });

  it("선거 관리자도 맡은 초안을 파기할 수 있다", async () => {
    const d = await setupDraft(ctx, org, { count: 4 });
    const admin = await member(ctx, org, 712, "ELECTION_ADMIN");
    assert.equal((await ctx.call("DELETE", E(d), { token: admin.token })).status, 200);
  });

  it("초안이 쓰고 있어서 지우지 못하던 명단은 그 초안을 파기하면 지울 수 있다", async () => {
    const d = await setupDraft(ctx, org, { count: 4 });
    const blocked = await ctx.call("DELETE", `/groups/${d.groupId}`, { token: t });
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.code, "ROSTER_IN_USE");
    assert.deepEqual(blocked.body.elections.map((x: { id: string; reason: string }) => [x.id, x.reason]), [[d.electionId, "DRAFT"]]);
    assert.equal((await ctx.call("DELETE", E(d), { token: t })).status, 200);
    const gone = await ctx.call("DELETE", `/groups/${d.groupId}`, { token: t });
    assert.equal(gone.status, 200, JSON.stringify(gone.body));
    assert.equal(gone.body.deleted, true);
  });

  it("파기와 확정이 동시에 와도 하나만 된다", async () => {
    for (let round = 0; round < 3; round++) {
      const d = await setupDraft(ctx, org, { count: 4, trustees: 2 });
      await submitKey(d, 0);
      const [del, frz] = await Promise.all([ctx.call("DELETE", E(d), { token: t }), ctx.call("POST", `${E(d)}/freeze`, { token: t })]);
      const n = (await left(d)).election;
      if (del.status === 200) {
        assert.equal(frz.status, 404);
        assert.equal(n, 0);
        assert.equal(ctx.box.registered.has(d.electionId), false, "파기된 초안이 투표함에 등록되면 안 된다");
      } else {
        assert.equal(del.status, 409);
        assert.equal(frz.status, 200);
        assert.equal(n, 1);
      }
    }
  });

  it("위원을 다시 지정하면 자리가 그대로인 위원의 키는 남고, 빠진 위원의 키만 지운다", async () => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 3 });
    const [a, b, c] = d.trustees;
    const fresh = await ctx.login(sid(950), "새위원");
    await submitKey(d, 0);
    await submitKey(d, 1);
    await submitKey(d, 2);
    const keyOf = async (userId: string) => (await ctx.prisma.trustee.findUnique({ where: { electionId_userId: { electionId: d.electionId, userId } } }))?.publicKey ?? null;
    const before = { a: await keyOf(a.id), b: await keyOf(b.id) };

    // 세 번째 위원을 다른 사람으로 바꾼다: 앞의 두 사람은 그대로다
    const swap = await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: [a.id, b.id, fresh.id] } });
    assert.equal(swap.status, 200);
    assert.deepEqual(swap.body.resubmit, []);
    assert.deepEqual({ a: await keyOf(a.id), b: await keyOf(b.id) }, before);
    assert.equal(await keyOf(c.id), null);
    assert.equal(await keyOf(fresh.id), null);
    const admin = await ctx.call("GET", `${E(d)}/admin`, { token: t });
    assert.deepEqual(admin.body.trustees.map((x: { userId: string; keySubmitted: boolean }) => [x.userId, x.keySubmitted]), [[a.id, true], [b.id, true], [fresh.id, false]]);
    // 새 위원이 키를 내기 전에는 확정할 수 없다
    assert.equal((await ctx.call("POST", `${E(d)}/freeze`, { token: t })).status, 409);

    // 순서를 바꾸면 번호가 바뀐 사람은 다시 내야 한다 (키의 증명이 위원 번호에 묶여 있다)
    const reorder = await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: [b.id, a.id, fresh.id] } });
    assert.deepEqual([...reorder.body.resubmit].sort(), [a.id, b.id].sort());
    assert.equal(await keyOf(a.id), null);
    assert.equal(await keyOf(b.id), null);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "election.trustees.set", resourceId: d.electionId }, orderBy: { seq: "desc" } });
    assert.deepEqual({ kept: (log.detail as { keysKept: number }).keysKept, dropped: (log.detail as { keysDropped: number }).keysDropped }, { kept: 0, dropped: 2 });

    // 남긴 키와 새로 낸 키로 확정하고 실제로 투표권을 받을 수 있다
    const d2 = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR });
    const other = await ctx.login(sid(951), "교체위원");
    await submitKey(d2, 0);
    await submitKey(d2, 1);
    await ctx.call("PUT", `${E(d2)}/trustees`, { token: t, body: { userIds: [d2.trustees[0].id, other.id] } });
    d2.trustees[1] = other;
    await submitKey(d2, 1);
    const frozen = await ctx.call("POST", `${E(d2)}/freeze`, { token: t });
    assert.equal(frozen.status, 200, JSON.stringify(frozen.body));
    const election = ctx.box.registered.get(d2.electionId)!.election;
    assert.equal(election.trustees!.length, 2);
    assert.equal((await obtainToken(ctx, election, (await ctx.login(sid(1))).token)).res.status, 200);
  });
});

describe("투표율 마일스톤", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  it("도달 여부와 남은 사람 수는 개표 기준과 같은 셈법으로 정한다", () => {
    const at = (percent: number, electorate: number, voted: number) => {
      const [m] = milestoneProgress([{ percent }], electorate, voted);
      return [m.reached, m.remaining];
    };
    assert.deepEqual(at(50, 74, 0), [false, 37]);
    assert.deepEqual(at(50, 74, 36), [false, 1]);
    assert.deepEqual(at(50, 74, 37), [true, 0]);
    // 선거인이 홀수면 절반을 넘겨야 50%다
    assert.deepEqual(at(50, 75, 37), [false, 1]);
    assert.deepEqual(at(50, 75, 38), [true, 0]);
    assert.deepEqual(at(33.3, 3, 0), [false, 1]);
    assert.deepEqual(at(33.4, 3, 1), [false, 1]);
    assert.deepEqual(at(66.7, 3, 2), [false, 1]);
    assert.deepEqual(at(100, 3, 3), [true, 0]);
    assert.deepEqual(at(0.1, 1000, 1), [true, 0]);
    assert.deepEqual(at(50, 0, 0), [false, 0], "선거인이 없으면 도달하지 않은 것으로 본다");
    assert.deepEqual(at(50, 10, 9), [true, 0]);
  });

  it("퍼센트와 이름, 개수를 검사하고 낮은 것부터 정리한다", () => {
    assert.deepEqual(parseMilestones(undefined), []);
    assert.deepEqual(parseMilestones([{ percent: 50, label: " 목표 " }, { percent: 33.3 }, { percent: 100, label: "" }]), [{ percent: 33.3 }, { percent: 50, label: "목표" }, { percent: 100 }]);
    for (const bad of [
      "x", [{ percent: 0 }], [{ percent: -1 }], [{ percent: 100.1 }], [{ percent: 33.33 }], [{ percent: "50" }], [{}], [null],
      [{ percent: 50 }, { percent: 50 }], [{ percent: 50, label: "가".repeat(21) }], [{ percent: 50, label: 3 }],
      Array.from({ length: 6 }, (_, i) => ({ percent: i + 1 })),
    ]) assert.throws(() => parseMilestones(bad), JSON.stringify(bad));
    assert.equal(parseMilestones(Array.from({ length: 5 }, (_, i) => ({ percent: i + 1, label: "가".repeat(20) }))).length, 5);
  });

  it("초안을 만들거나 고칠 때 잘못된 마일스톤은 400 으로 거절한다", async () => {
    const d = await setupDraft(ctx, org, { count: 4, rules: { revote: false, milestones: [{ percent: 75, label: "총투표 성립" }, { percent: 50 }] } });
    const rules = async () => (await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).rules as { milestones: unknown };
    assert.deepEqual((await rules()).milestones, [{ percent: 50 }, { percent: 75, label: "총투표 성립" }]);
    const bad = await ctx.call("PATCH", `/elections/${d.electionId}`, { token: t, body: { rules: { milestones: [{ percent: 120 }] } } });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, "INVALID_MILESTONES");
    assert.deepEqual((await rules()).milestones, [{ percent: 50 }, { percent: 75, label: "총투표 성립" }]);
    await assert.rejects(setupDraft(ctx, org, { count: 4, rules: { milestones: [{ percent: 10 }, { percent: 10 }] } }), /INVALID_MILESTONES/);
    assert.equal((await ctx.call("PATCH", `/elections/${d.electionId}`, { token: t, body: { rules: { revote: false, milestones: [] } } })).status, 200);
    assert.deepEqual((await rules()).milestones, []);
  });

  it("개표 기준이 없어도 투표율 페이지에 마일스톤이 나오고, 개표를 막지 않는다", async () => {
    const d = await setupDraft(ctx, org, {
      count: 40, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0,
      rules: { revote: false, milestones: [{ percent: 5, label: "목표" }, { percent: 2.5 }, { percent: 50 }] },
    });
    const election = await freeze(ctx, org, d);
    assert.equal(ctx.box.registered.get(d.electionId)!.holdDecryptions, undefined, "마일스톤만으로는 복호화를 붙잡지 않는다");
    const path = `/elections/${d.electionId}/turnout`;
    const first = await ctx.call("GET", path);
    assert.deepEqual({ quorumPct: first.body.quorumPct, quorumMet: first.body.quorumMet }, { quorumPct: null, quorumMet: null });
    assert.deepEqual(first.body.milestones, [
      { percent: 2.5, reached: false, remaining: 1 },
      { percent: 5, label: "목표", reached: false, remaining: 2 },
      { percent: 50, reached: false, remaining: 20 },
    ]);
    for (const n of [1, 2]) assert.equal((await obtainToken(ctx, election, (await ctx.login(sid(n))).token)).res.status, 200);
    const second = await ctx.call("GET", path);
    assert.deepEqual(second.body.milestones.map((m: { reached: boolean; remaining: number }) => [m.reached, m.remaining]), [[true, 0], [true, 0], [false, 18]]);
    // 선거 정보에도 설정이 그대로 실려 있다
    const info = await ctx.call("GET", `/elections/${d.electionId}`, { token: t });
    assert.deepEqual(info.body.rules.milestones, [{ percent: 2.5 }, { percent: 5, label: "목표" }, { percent: 50 }]);
    // 50% 마일스톤에 못 미쳤어도 마감하면 개표 기준 확인을 그대로 통과한다
    ctx.clock.advance(11 * HOUR);
    const release = await ctx.call("POST", `/elections/${d.electionId}/tally/release`, { token: t });
    assert.equal(release.status, 200, JSON.stringify(release.body));
    ctx.clock.advance(-11 * HOUR);
  });

  it("선거인이 적으면 남은 사람 수를, 마감 후에만 공개하면 도달 여부를 알리지 않는다", async () => {
    const small = await setupDraft(ctx, org, {
      count: 10, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10,
      rules: { revote: false, quorum: { enabled: true, turnoutPct: 30 }, milestones: [{ percent: 50 }] },
    });
    await freeze(ctx, org, small);
    const a = await ctx.call("GET", `/elections/${small.electionId}/turnout`);
    // 선거인이 적은 선거는 마감 전에는 비율과 함께 도달 여부도 알리지 않는다
    assert.deepEqual(a.body.milestones, [{ percent: 50, reached: null }]);
    assert.equal(a.body.quorumPct, 30);

    const hidden = await setupDraft(ctx, org, {
      count: 40, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, turnoutVisibility: "PUBLIC", turnoutRefreshMin: -1,
      rules: { revote: false, milestones: [{ percent: 50 }] },
    });
    await freeze(ctx, org, hidden);
    const b = await ctx.call("GET", `/elections/${hidden.electionId}/turnout`);
    assert.deepEqual(b.body.milestones, [{ percent: 50, reached: null }]);
    const none = await setupDraft(ctx, org, { count: 40, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0 });
    await freeze(ctx, org, none);
    assert.equal("milestones" in (await ctx.call("GET", `/elections/${none.electionId}/turnout`)).body, false);
  });
});
