import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN_ID, type Ctx, type Draft, type Org, freeze, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

describe("단체 만들기와 확인된 단체", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const audits = (action: string, actorId: string) => ctx.prisma.auditLog.findMany({ where: { action, actorId }, orderBy: { seq: "asc" } });

  it("로그인한 사람은 누구나 단체를 만들고, 만든 사람이 그 단체의 관리자가 된다", async () => {
    const u = await ctx.login(sid(11));
    const r = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "  문화행사  위원회 " } });
    assert.equal(r.status, 201);
    assert.equal(r.body.name, "문화행사 위원회");
    assert.equal(r.body.verified, false);
    assert.match(r.body.slug, /^org-[0-9a-f]{10}$/);

    const row = await ctx.prisma.organization.findUniqueOrThrow({ where: { id: r.body.id } });
    assert.equal(row.createdById, u.id);
    const me = await ctx.call("GET", "/me", { token: u.token });
    assert.deepEqual(
      me.body.grants.map((g: { role: string; resourceType: string; resourceId: string }) => [g.role, g.resourceType, g.resourceId]),
      [["ORG_ADMIN", "ORGANIZATION", r.body.id]],
    );
    // 받은 권한으로 바로 명단을 만들 수 있고, 남의 단체에는 미치지 않는다
    assert.equal((await ctx.call("POST", `/orgs/${r.body.id}/groups`, { token: u.token, body: { name: "명단" } })).status, 201);
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: u.token, body: { name: "명단" } })).status, 403);

    const [created] = await audits("org.create", u.id);
    assert.equal(created.resourceId, r.body.id);
    const grantId = me.body.grants[0].id;
    assert.deepEqual(created.detail, { slug: r.body.slug, grantId });
    const [granted] = await audits("grant.create", u.id);
    assert.equal(granted.resourceId, r.body.id);
    assert.deepEqual(granted.detail, { grantId, userId: u.id, role: "ORG_ADMIN", permission: null, expiresAt: null, reason: "org.create" });
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
  });

  it("이름은 2~40자, slug 는 보내면 그대로 쓰고 겹치면 409", async () => {
    const u = await ctx.login(sid(12));
    for (const name of ["가", "   가   ", "가".repeat(41)]) {
      const r = await ctx.call("POST", "/orgs", { token: u.token, body: { name } });
      assert.equal(r.status, 400, name);
      assert.equal(r.body.code, "ORG_NAME_INVALID");
    }
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: {} })).status, 400);
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: { name: "동아리", slug: "Bad Slug" } })).status, 400);
    assert.equal((await ctx.call("POST", "/orgs", { body: { name: "동아리" } })).status, 401);

    const ok = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "가".repeat(40), slug: "club" } });
    assert.equal(ok.status, 201);
    assert.equal(ok.body.slug, "club");
    const dup = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "다른 동아리", slug: "club" } });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "ORG_EXISTS");
    assert.equal(await ctx.prisma.organization.count({ where: { createdById: u.id } }), 1);
    assert.equal(await ctx.prisma.grant.count({ where: { userId: u.id } }), 1);
  });

  it("한 사람이 만들 수 있는 단체는 5개까지이고, 권한을 회수해도 수는 줄지 않는다", async () => {
    const u = await ctx.login(sid(13));
    const made = await Promise.all(Array.from({ length: 7 }, (_, i) => ctx.call("POST", "/orgs", { token: u.token, body: { name: `단체 ${i}` } })));
    assert.equal(made.filter((r) => r.status === 201).length, 5);
    const refused = made.filter((r) => r.status !== 201);
    assert.equal(refused.length, 2);
    for (const r of refused) {
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "ORG_LIMIT");
    }
    assert.equal(await ctx.prisma.organization.count({ where: { createdById: u.id } }), 5);
    assert.equal(await ctx.prisma.grant.count({ where: { userId: u.id, role: "ORG_ADMIN" } }), 5);
    const denied = await audits("org.create.denied", u.id);
    assert.equal(denied.length, 2);
    assert.deepEqual(denied[0].detail, { reason: "LIMIT" });

    const me = await ctx.call("GET", "/me", { token: u.token });
    assert.equal((await ctx.call("DELETE", `/grants/${me.body.grants[0].id}`, { token: u.token })).status, 204);
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: { name: "여섯 번째" } })).status, 403);
  });

  it("시스템 관리자는 수 제한이 없고 관리자 권한을 자동으로 받지 않는다", async () => {
    const before = await ctx.prisma.grant.count({ where: { userId: org.admin.id } });
    for (let i = 0; i < 6; i++) {
      const r = await ctx.call("POST", "/orgs", { token: org.admin.token, body: { name: `시스템이 만든 단체 ${i}` } });
      assert.equal(r.status, 201);
    }
    assert.equal(await ctx.prisma.grant.count({ where: { userId: org.admin.id } }), before);
    const last = (await audits("org.create", org.admin.id)).at(-1)!;
    assert.equal((last.detail as { grantId: string | null }).grantId, null);
  });

  it("확인 표시는 시스템 관리자만 하고, 감사 로그에 남는다", async () => {
    const u = await ctx.login(sid(14));
    const mine = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "총학생회", slug: "council" } });
    assert.equal(mine.status, 201);

    // 단체 관리자 본인도, 다른 단체의 관리자도 할 수 없다
    for (const token of [u.token, org.orgAdmin.token]) {
      for (const method of ["POST", "DELETE"]) {
        const r = await ctx.call(method, `/orgs/${mine.body.id}/verify`, { token });
        assert.equal(r.status, 403, method);
      }
    }
    assert.equal((await audits("org.verify.denied", u.id)).length, 2);
    assert.equal((await ctx.call("POST", `/orgs/${mine.body.id}/verify`)).status, 401);
    assert.equal((await ctx.call("POST", "/orgs/nope/verify", { token: org.admin.token })).status, 404);

    const v = await ctx.call("POST", "/orgs/council/verify", { token: org.admin.token });
    assert.equal(v.status, 200);
    assert.deepEqual(v.body, { id: mine.body.id, slug: "council", name: "총학생회", verified: true });
    const row = await ctx.prisma.organization.findUniqueOrThrow({ where: { id: mine.body.id } });
    assert.equal(row.verifiedById, org.admin.id);
    assert.ok(row.verifiedAt);
    // 두 번 해도 기록은 한 줄
    assert.equal((await ctx.call("POST", `/orgs/${mine.body.id}/verify`, { token: org.admin.token })).body.verified, true);
    const verified = (await audits("org.verify", org.admin.id)).filter((a) => a.resourceId === mine.body.id);
    assert.equal(verified.length, 1);
    assert.deepEqual(verified[0].detail, { slug: "council" });

    const list = await ctx.call("GET", "/orgs", { token: u.token });
    assert.equal(list.body.find((o: { id: string }) => o.id === mine.body.id).verified, true);
    assert.equal(list.body.find((o: { id: string }) => o.id === org.orgId).verified, false);

    const un = await ctx.call("DELETE", `/orgs/${mine.body.id}/verify`, { token: org.admin.token });
    assert.equal(un.status, 200);
    assert.equal(un.body.verified, false);
    const cleared = await ctx.prisma.organization.findUniqueOrThrow({ where: { id: mine.body.id } });
    assert.equal(cleared.verifiedAt, null);
    assert.equal(cleared.verifiedById, null);
    assert.equal((await ctx.call("DELETE", `/orgs/${mine.body.id}/verify`, { token: org.admin.token })).body.verified, false);
    assert.equal((await audits("org.unverify", org.admin.id)).length, 1);
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
  });

  it("선거 목록과 상세에 단체 이름과 확인 여부가 온다", async () => {
    const d: Draft = await setupDraft(ctx, org, { count: 3, trustees: 1 });
    await freeze(ctx, org, d);
    const voter = await ctx.login(sid(1));
    const item = (await ctx.call("GET", "/elections", { token: voter.token })).body.find((e: { id: string }) => e.id === d.electionId);
    assert.deepEqual(item.org, { name: "하우스연합회", verified: false });
    assert.deepEqual((await ctx.call("GET", `/elections/${d.electionId}`, { token: voter.token })).body.org, { name: "하우스연합회", verified: false });

    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
    const after = (await ctx.call("GET", "/elections", { token: voter.token })).body.find((e: { id: string }) => e.id === d.electionId);
    assert.deepEqual(after.org, { name: "하우스연합회", verified: true });
    assert.deepEqual((await ctx.call("GET", `/elections/${d.electionId}`, { token: voter.token })).body.org, { name: "하우스연합회", verified: true });
  });

  it("권한 목록에는 받은 사람의 이름과 학번이 함께 온다", async () => {
    const u = await ctx.login(sid(15), "나목련");
    const mine = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "목련 동아리" } });
    const list = await ctx.call("GET", `/grants?resourceType=ORGANIZATION&resourceId=${mine.body.id}`, { token: u.token });
    assert.equal(list.status, 200);
    assert.equal(list.body.length, 1);
    assert.equal(list.body[0].role, "ORG_ADMIN");
    assert.deepEqual(list.body[0].user, { name: "나목련", studentId: sid(15) });
    // 남의 단체의 권한 목록은 볼 수 없다
    assert.equal((await ctx.call("GET", `/grants?resourceType=ORGANIZATION&resourceId=${org.orgId}`, { token: u.token })).status, 403);
  });

  it("감사 로그는 최근 것부터도 쪽을 나눠 읽을 수 있다", async () => {
    const t = org.admin.token;
    const total = await ctx.prisma.auditLog.count();
    const first = await ctx.call("GET", "/audit?order=desc&limit=3", { token: t });
    assert.equal(first.status, 200);
    const seqs = first.body.items.map((x: { seq: string }) => Number(x.seq));
    assert.deepEqual(seqs, [total, total - 1, total - 2]);
    assert.equal(first.body.next, String(total - 2));
    const second = await ctx.call("GET", `/audit?order=desc&limit=3&before=${first.body.next}`, { token: t });
    assert.deepEqual(second.body.items.map((x: { seq: string }) => Number(x.seq)), [total - 3, total - 4, total - 5]);
    const tail = await ctx.call("GET", "/audit?order=desc&limit=500&before=3", { token: t });
    assert.deepEqual(tail.body.items.map((x: { seq: string }) => x.seq), ["2", "1"]);
    assert.equal(tail.body.next, null);
    assert.equal((await ctx.call("GET", "/audit?order=up", { token: t })).status, 400);
    assert.equal((await ctx.call("GET", "/audit?before=x", { token: t })).status, 400);
    // 기본 순서는 그대로다
    assert.deepEqual((await ctx.call("GET", "/audit?limit=2", { token: t })).body.items.map((x: { seq: string }) => x.seq), ["1", "2"]);
  });

  it("시스템 관리자 계정은 SYSTEM_ADMIN_SUBS 로 정해진다", async () => {
    // 이 시험들이 기대는 전제: ADMIN_ID 로 로그인한 사람만 시스템 범위의 권한을 가진다
    const me = await ctx.call("GET", "/me", { token: (await ctx.login(ADMIN_ID, "관리자")).token });
    assert.ok(me.body.grants.some((g: { role: string; resourceType: string }) => g.role === "SYSTEM_ADMIN" && g.resourceType === "SYSTEM"));
  });
});
