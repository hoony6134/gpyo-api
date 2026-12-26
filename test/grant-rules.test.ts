import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN_ID, type Ctx, type Org, setupOrg, sid, startApp } from "./helpers.js";

describe("권한 부여의 한계: 시스템 범위, 자기 부여, 기한, 마지막 관리자", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const grant = (token: string, body: Record<string, unknown>) => ctx.call("POST", "/grants", { token, body });
  const onOrg = (userId: string, role: string, extra: Record<string, unknown> = {}) => ({ userId, role, resourceType: "ORGANIZATION", resourceId: org.orgId, ...extra });

  it("시스템 범위에는 시스템 관리자와 감사 역할만 줄 수 있다", async () => {
    const u = await ctx.login(sid(101));
    for (const role of ["ORG_ADMIN", "ELECTION_ADMIN", "ROSTER_MANAGER", "ELIGIBILITY_REVIEWER", "OBSERVER"]) {
      const r = await grant(org.admin.token, { userId: u.id, role, resourceType: "SYSTEM" });
      assert.equal(r.status, 400, role);
      assert.equal(r.body.code, "ROLE_NOT_FOR_SYSTEM");
    }
    // 시스템 관리자에게 없는 개별 권한도 시스템 범위에 줄 수 없다
    assert.equal((await grant(org.admin.token, { userId: u.id, permission: "electorate.view", resourceType: "SYSTEM" })).body.code, "GRANT_EXCEEDS_OWN");
    assert.equal((await grant(org.admin.token, { userId: u.id, role: "AUDITOR", resourceType: "SYSTEM" })).status, 201);
  });

  it("자기 자신에게는 권한을 줄 수 없다", async () => {
    for (const [token, body] of [
      [org.admin.token, { userId: org.admin.id, role: "AUDITOR", resourceType: "SYSTEM" }],
      [org.admin.token, { userId: org.admin.id, role: "SYSTEM_ADMIN", resourceType: "SYSTEM" }],
      [org.orgAdmin.token, onOrg(org.orgAdmin.id, "ORG_ADMIN")],
      [org.orgAdmin.token, onOrg(org.orgAdmin.id, "ROSTER_MANAGER")],
    ] as const) {
      const r = await grant(token, body);
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "SELF_GRANT");
    }
    const denied = await ctx.prisma.auditLog.findMany({ where: { action: "grant.create.denied", actorId: org.admin.id } });
    assert.ok(denied.some((x) => (x.detail as { reason: string }).reason === "SELF"));
    const groups = await ctx.call("GET", `/orgs/${org.orgId}/groups`, { token: org.admin.token });
    assert.equal(groups.status, 403, "시스템 관리자는 여전히 명단을 볼 수 없다");
  });

  it("시스템 관리자는 관리자가 없는 단체에만 단체 관리자를 세울 수 있다", async () => {
    const u = await ctx.login(sid(102));
    // 이미 관리자가 있는 단체: 관리자를 더하지도, 감사를 붙이지도 못한다
    for (const role of ["ORG_ADMIN", "AUDITOR"]) {
      const r = await grant(org.admin.token, onOrg(u.id, role));
      assert.equal(r.status, 403, role);
      assert.equal(r.body.code, "GRANT_EXCEEDS_OWN");
    }
    // 그 단체의 관리자는 할 수 있다
    assert.equal((await grant(org.orgAdmin.token, onOrg(u.id, "AUDITOR"))).status, 201);
    // 시스템 관리자가 만든 단체에는 아직 관리자가 없으므로 처음 한 명을 세울 수 있다
    const fresh = await ctx.call("POST", "/orgs", { token: org.admin.token, body: { name: "새 단체" } });
    assert.equal((await grant(org.admin.token, { userId: u.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: fresh.body.id })).status, 201);
    const second = await ctx.login(sid(103));
    assert.equal((await grant(org.admin.token, { userId: second.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: fresh.body.id })).status, 403);
  });

  it("기한부 관리자가 세운 관리자는 그 기한을 넘지 않고, 기한부 관리자는 기한 없는 마지막 관리자를 회수할 수 없다", async () => {
    const temp = await ctx.login(sid(104), "임시관리자");
    const friend = await ctx.login(sid(105));
    const other = await ctx.login(sid(106));
    const until = new Date(ctx.clock.now().getTime() + 3_600_000);
    const t = await grant(org.orgAdmin.token, onOrg(temp.id, "ORG_ADMIN", { expiresAt: until.toISOString() }));
    assert.equal(t.status, 201);

    // 권한을 줄 수 있는 역할(단체 관리자, grant.manage)은 기한을 적지 않거나 더 길게 적어도 주는 사람의 기한으로 줄어든다
    const noExpiry = await grant(temp.token, onOrg(friend.id, "ORG_ADMIN"));
    assert.equal(noExpiry.status, 201);
    assert.equal(noExpiry.body.expiresAt, until.toISOString());
    const later = new Date(until.getTime() + 86_400_000).toISOString();
    assert.equal((await grant(temp.token, { userId: other.id, permission: "grant.manage", resourceType: "ORGANIZATION", resourceId: org.orgId, expiresAt: later })).body.expiresAt, until.toISOString());
    const log = await ctx.prisma.auditLog.findMany({ where: { action: "grant.create", actorId: temp.id }, orderBy: { seq: "asc" } });
    assert.deepEqual(log.map((x) => (x.detail as { cappedFrom?: string | null }).cappedFrom), [null, later]);
    // 더 짧게 적으면 그대로이고, grant.manage 가 없는 역할은 줄이지 않는다
    const shorter = new Date(until.getTime() - 60_000).toISOString();
    assert.equal((await grant(temp.token, onOrg(other.id, "ORG_ADMIN", { expiresAt: shorter }))).body.expiresAt, shorter);
    assert.equal((await grant(temp.token, onOrg(other.id, "ROSTER_MANAGER"))).body.expiresAt, null);
    // 기한 없는 관리자가 주면 기한 없이 간다
    const third = await ctx.login(sid(108));
    assert.equal((await grant(org.orgAdmin.token, onOrg(third.id, "ORG_ADMIN", { note: "공동 관리자" }))).body.expiresAt, null);
    await ctx.prisma.grant.updateMany({ where: { userId: third.id }, data: { revokedAt: ctx.clock.now() } });

    // 임시 관리자는 자신을 임명한(기한 없는 마지막) 관리자를 회수할 수 없다
    const list = (await ctx.call("GET", `/grants?resourceType=ORGANIZATION&resourceId=${org.orgId}`, { token: temp.token })).body as { id: string; userId: string; role: string; revokeBlockedBy: string | null }[];
    const appointer = list.find((g) => g.userId === org.orgAdmin.id && g.role === "ORG_ADMIN")!;
    assert.equal(appointer.revokeBlockedBy, "LAST_ORG_ADMIN");
    assert.equal(list.find((g) => g.id === t.body.id)!.revokeBlockedBy, null);
    const evict = await ctx.call("DELETE", `/grants/${appointer.id}`, { token: temp.token });
    assert.equal(evict.status, 409);
    assert.equal(evict.body.code, "LAST_ORG_ADMIN");

    // 기한이 지나면 임시 관리자와 그가 세운 사람 모두 권한이 없고, 원래 관리자는 그대로다
    ctx.clock.advance(2 * 3_600_000);
    for (const who of [temp, friend]) assert.equal((await ctx.call("GET", `/orgs/${org.orgId}/groups`, { token: who.token })).status, 403);
    assert.equal((await ctx.call("GET", `/orgs/${org.orgId}/groups`, { token: org.orgAdmin.token })).status, 200);
    ctx.clock.advance(-2 * 3_600_000);
  });

  it("마지막 시스템 관리자는 회수할 수 없다", async () => {
    const second = await ctx.login(sid(107), "시스템관리자2");
    const g2 = await grant(org.admin.token, { userId: second.id, role: "SYSTEM_ADMIN", resourceType: "SYSTEM" });
    assert.equal(g2.status, 201);
    const list = async () => (await ctx.call("GET", "/grants?resourceType=SYSTEM", { token: second.token })).body as { id: string; userId: string; role: string; revokeBlockedBy: string | null }[];
    const first = (await list()).find((g) => g.userId === org.admin.id && g.role === "SYSTEM_ADMIN")!;
    assert.equal(first.revokeBlockedBy, null);
    assert.equal((await ctx.call("DELETE", `/grants/${first.id}`, { token: second.token })).status, 204);
    assert.equal((await list()).find((g) => g.id === g2.body.id)!.revokeBlockedBy, "LAST_SYSTEM_ADMIN");
    const last = await ctx.call("DELETE", `/grants/${g2.body.id}`, { token: second.token });
    assert.equal(last.status, 409);
    assert.equal(last.body.code, "LAST_SYSTEM_ADMIN");
    // SYSTEM_ADMIN_SUBS 에 있어도 회수된 계정은 다시 받지 않는다(기존 동작)
    const again = await ctx.login(ADMIN_ID);
    assert.equal((await ctx.call("GET", "/me", { token: again.token })).body.grants.filter((g: { role: string }) => g.role === "SYSTEM_ADMIN").length, 0);
    assert.equal((await ctx.call("GET", "/audit/verify", { token: second.token })).status, 200);
  });
});
