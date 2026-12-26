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

  it("주소 이름은 단체 id 와 겹칠 수 없고, id 로 부른 요청은 늘 그 id 의 단체로 간다", async () => {
    const u = await ctx.login(sid(14));
    // 남의 단체 id 를 주소 이름으로 등록할 수 없다. id 처럼 생긴 이름도 안 된다.
    for (const slug of [org.orgId, "c" + "a1".repeat(12)]) {
      const r = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "하우스연합회", slug } });
      assert.equal(r.status, 400, slug);
      assert.equal(r.body.code, "ORG_SLUG_RESERVED");
    }
    assert.equal(await ctx.prisma.organization.count({ where: { createdById: u.id } }), 0);
    assert.equal((await audits("org.create.denied", u.id)).length, 2);
    // DB 도 막는다
    await assert.rejects(ctx.prisma.organization.create({ data: { slug: org.orgId, name: "x" } }));

    // 주소 이름으로도 부를 수 있지만 id 가 먼저이고, 권한을 줄 때와 볼 때는 id 만 받는다
    const groups = (ref: string) => ctx.call("GET", `/orgs/${ref}/groups`, { token: org.orgAdmin.token });
    assert.equal((await groups(org.orgId)).status, 200);
    assert.equal((await groups("house")).status, 200);
    assert.equal((await ctx.call("GET", `/grants?resourceType=ORGANIZATION&resourceId=${org.orgId}`, { token: org.orgAdmin.token })).status, 200);
    assert.equal((await ctx.call("GET", "/grants?resourceType=ORGANIZATION&resourceId=house", { token: org.orgAdmin.token })).status, 404);
    const bySlug = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: u.id, role: "ROSTER_MANAGER", resourceType: "ORGANIZATION", resourceId: "house" } });
    assert.equal(bySlug.status, 404);
  });

  it("한 사람이 만들 수 있는 단체는 10개까지이고, 권한을 회수해도 수는 줄지 않는다", async () => {
    const u = await ctx.login(sid(13));
    const made = await Promise.all(Array.from({ length: 12 }, (_, i) => ctx.call("POST", "/orgs", { token: u.token, body: { name: `단체 ${i}` } })));
    assert.equal(made.filter((r) => r.status === 201).length, 10);
    const refused = made.filter((r) => r.status !== 201);
    assert.equal(refused.length, 2);
    for (const r of refused) {
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "ORG_LIMIT");
    }
    assert.match(refused[0].body.message, /10개까지/);
    assert.equal(await ctx.prisma.organization.count({ where: { createdById: u.id } }), 10);
    assert.equal(await ctx.prisma.grant.count({ where: { userId: u.id, role: "ORG_ADMIN" } }), 10);
    const denied = await audits("org.create.denied", u.id);
    assert.equal(denied.length, 2);
    assert.deepEqual(denied[0].detail, { reason: "LIMIT", limit: 10 });

    const me = await ctx.call("GET", "/me", { token: u.token });
    const mine = me.body.grants[0];
    // 혼자 관리하는 단체의 권한은 내려놓을 수 없다.
    const last = await ctx.call("DELETE", `/grants/${mine.id}`, { token: u.token });
    assert.equal(last.status, 409);
    assert.equal(last.body.code, "LAST_ORG_ADMIN");
    // 다른 관리자를 세운 뒤에는 내려놓을 수 있다. 둘이 동시에 서로를 회수해도 한 명은 남는다.
    const heir = await ctx.login(sid(28));
    const given = await ctx.call("POST", "/grants", {
      token: u.token, body: { userId: heir.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: mine.resourceId },
    });
    assert.equal(given.status, 201);
    const both = await Promise.all([
      ctx.call("DELETE", `/grants/${mine.id}`, { token: u.token }),
      ctx.call("DELETE", `/grants/${given.body.id}`, { token: u.token }),
    ]);
    assert.deepEqual(both.map((r) => r.status).sort(), [204, 409]);
    if (both[0].status === 409) {
      assert.equal((await ctx.call("DELETE", `/grants/${mine.id}`, { token: u.token })).status, 409);
      const again = await ctx.call("POST", "/grants", {
        token: u.token, body: { userId: heir.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: mine.resourceId },
      });
      assert.equal(again.status, 201);
      assert.equal((await ctx.call("DELETE", `/grants/${mine.id}`, { token: u.token })).status, 204);
    }
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: { name: "열한 번째" } })).status, 403);
  });

  it("시스템 관리자는 수 제한이 없고 관리자 권한을 자동으로 받지 않는다", async () => {
    const before = await ctx.prisma.grant.count({ where: { userId: org.admin.id } });
    for (let i = 0; i < 11; i++) {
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
    const d: Draft = await setupDraft(ctx, org, { count: 3, trustees: 2 });
    await freeze(ctx, org, d);
    const voter = await ctx.login(sid(1));
    const item = (await ctx.call("GET", "/elections", { token: voter.token })).body.find((e: { id: string }) => e.id === d.electionId);
    assert.deepEqual(item.org, { name: "하우스연합회", verified: false, personal: false });
    assert.deepEqual((await ctx.call("GET", `/elections/${d.electionId}`, { token: voter.token })).body.org, { name: "하우스연합회", verified: false, personal: false });

    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
    const after = (await ctx.call("GET", "/elections", { token: voter.token })).body.find((e: { id: string }) => e.id === d.electionId);
    assert.deepEqual(after.org, { name: "하우스연합회", verified: true, personal: false });
    assert.deepEqual((await ctx.call("GET", `/elections/${d.electionId}`, { token: voter.token })).body.org, { name: "하우스연합회", verified: true, personal: false });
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

  it("한도 요청: 내고, 승인받으면 한도가 늘고, 사유는 감사 로그에 남지 않는다", async () => {
    const u = await ctx.login(sid(16), "도라지");
    const admin = org.admin.token;
    const fresh = await ctx.call("GET", "/org-quota-requests/mine", { token: u.token });
    assert.deepEqual(fresh.body, { quota: 10, used: 0, unlimited: false, max: 100, request: null });
    assert.equal((await ctx.call("GET", "/org-quota-requests/mine", { token: admin })).body.unlimited, true);
    assert.equal((await ctx.call("GET", "/org-quota-requests/mine")).status, 401);

    // 형식: 사유가 있어야 하고, 지금 한도보다 크고 100 이하
    for (const body of [{ requested: 20 }, { reason: "   ", requested: 20 }, { reason: "x".repeat(501), requested: 20 }, { reason: "행사", requested: 101 }, { reason: "행사", requested: 12.5 }])
      assert.equal((await ctx.call("POST", "/org-quota-requests", { token: u.token, body })).status, 400, JSON.stringify(body).slice(0, 40));
    const low = await ctx.call("POST", "/org-quota-requests", { token: u.token, body: { reason: "행사", requested: 10 } });
    assert.equal(low.status, 400);
    assert.equal(low.body.code, "QUOTA_NOT_HIGHER");
    assert.equal((await ctx.call("POST", "/org-quota-requests", { token: admin, body: { reason: "행사", requested: 20 } })).body.code, "QUOTA_NOT_NEEDED");

    const SECRET = "학과 행사마다 단체를 따로 둡니다 (비공개 사유)";
    const [a, b] = await Promise.all([
      ctx.call("POST", "/org-quota-requests", { token: u.token, body: { reason: `  ${SECRET} `, requested: 30 } }),
      ctx.call("POST", "/org-quota-requests", { token: u.token, body: { reason: SECRET, requested: 30 } }),
    ]);
    // 대기 중인 요청은 하나뿐
    assert.deepEqual([a.status, b.status].sort(), [201, 409]);
    const made = a.status === 201 ? a : b;
    assert.equal((a.status === 201 ? b : a).body.code, "QUOTA_REQUEST_PENDING");
    assert.equal(made.body.status, "PENDING");
    assert.equal(made.body.reason, SECRET);
    assert.equal((await ctx.call("GET", "/org-quota-requests/mine", { token: u.token })).body.request.id, made.body.id);

    // 심사는 시스템 관리자만
    for (const [method, path] of [["GET", "/org-quota-requests"], ["POST", `/org-quota-requests/${made.body.id}/approve`], ["POST", `/org-quota-requests/${made.body.id}/reject`]]) {
      for (const token of [u.token, org.orgAdmin.token]) assert.equal((await ctx.call(method, path, { token, body: method === "POST" ? { note: "x" } : undefined })).status, 403, path);
    }
    assert.equal((await audits("org.quota.denied", u.id)).length, 3);

    const inbox = await ctx.call("GET", "/org-quota-requests", { token: admin });
    assert.equal(inbox.status, 200);
    const item = inbox.body.find((x: { id: string }) => x.id === made.body.id);
    assert.deepEqual(item.user, { id: u.id, name: "도라지", studentId: sid(16), quota: 10, used: 0 });
    assert.equal(item.reason, SECRET);

    // 요청한 수보다 많이, 또는 지금 한도 이하로는 줄 수 없다
    for (const granted of [31, 10]) {
      const bad = await ctx.call("POST", `/org-quota-requests/${made.body.id}/approve`, { token: admin, body: { granted } });
      assert.equal(bad.status, 400);
      assert.equal(bad.body.code, "QUOTA_GRANT_INVALID");
    }
    assert.equal((await ctx.call("POST", "/org-quota-requests/nope/approve", { token: admin, body: {} })).status, 404);
    const ok = await ctx.call("POST", `/org-quota-requests/${made.body.id}/approve`, { token: admin, body: { granted: 12, note: "우선 12개까지요" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, "APPROVED");
    assert.equal(ok.body.granted, 12);
    assert.equal((await ctx.call("POST", `/org-quota-requests/${made.body.id}/reject`, { token: admin, body: { note: "다시" } })).body.code, "QUOTA_REQUEST_DECIDED");
    const mine = await ctx.call("GET", "/org-quota-requests/mine", { token: u.token });
    assert.equal(mine.body.quota, 12);
    assert.equal(mine.body.request.note, "우선 12개까지요");

    // 늘어난 한도만큼만 만들 수 있다
    const made12 = await Promise.all(Array.from({ length: 13 }, (_, i) => ctx.call("POST", "/orgs", { token: u.token, body: { name: `행사 ${i}` } })));
    assert.equal(made12.filter((r) => r.status === 201).length, 12);
    assert.match(made12.find((r) => r.status === 403)!.body.message, /12개까지/);

    // 감사 로그: 누가 무엇을 했는지만 남고, 사유와 메모는 없다
    const [req] = await audits("org.quota.request", u.id);
    assert.deepEqual(req.detail, { requestId: made.body.id, requested: 30, quota: 10 });
    const approved = (await audits("org.quota.approve", org.admin.id)).at(-1)!;
    assert.deepEqual(approved.detail, { requestId: made.body.id, userId: u.id, requested: 30, granted: 12, from: 10 });
    const all = JSON.stringify(await ctx.prisma.auditLog.findMany({ select: { detail: true } }));
    assert.ok(!all.includes("비공개 사유") && !all.includes("우선 12개"));
    assert.equal((await ctx.call("GET", "/audit/verify", { token: admin })).body.ok, true);
  });

  it("한도 요청: 반려에는 이유가 있어야 하고, 한도는 그대로이며 다시 요청할 수 있다", async () => {
    const u = await ctx.login(sid(17));
    const admin = org.admin.token;
    const r = await ctx.call("POST", "/org-quota-requests", { token: u.token, body: { reason: "많이 필요해요", requested: 100 } });
    assert.equal(r.status, 201);
    for (const body of [{}, { note: "  " }]) assert.equal((await ctx.call("POST", `/org-quota-requests/${r.body.id}/reject`, { token: admin, body })).status, 400);
    const no = await ctx.call("POST", `/org-quota-requests/${r.body.id}/reject`, { token: admin, body: { note: "어디에 쓰는지 더 알려 주세요" } });
    assert.equal(no.status, 200);
    assert.equal(no.body.status, "REJECTED");
    assert.equal(no.body.granted, null);
    const mine = await ctx.call("GET", "/org-quota-requests/mine", { token: u.token });
    assert.equal(mine.body.quota, 10);
    assert.equal(mine.body.request.status, "REJECTED");
    assert.equal(mine.body.request.note, "어디에 쓰는지 더 알려 주세요");
    assert.deepEqual((await audits("org.quota.reject", org.admin.id)).at(-1)!.detail, { requestId: r.body.id, userId: u.id, requested: 100 });
    assert.equal((await ctx.call("POST", `/org-quota-requests/${r.body.id}/approve`, { token: admin, body: {} })).status, 409);

    const again = await ctx.call("POST", "/org-quota-requests", { token: u.token, body: { reason: "동아리 연합 행사 15개", requested: 15 } });
    assert.equal(again.status, 201);
    const list = await ctx.call("GET", "/org-quota-requests", { token: admin });
    // 대기 중인 것이 먼저 온다
    assert.equal(list.body[0].status, "PENDING");
    assert.ok(list.body.some((x: { id: string; status: string }) => x.id === r.body.id && x.status === "REJECTED"));
    assert.equal((await ctx.call("POST", `/org-quota-requests/${again.body.id}/approve`, { token: admin, body: {} })).body.granted, 15);
    assert.equal((await ctx.prisma.user.findUniqueOrThrow({ where: { id: u.id } })).orgQuota, 15);
  });

  it("단체 이름은 그 단체의 관리자가 바꾸고, 확인된 단체가 이름을 바꾸면 확인 표시가 떨어진다", async () => {
    const u = await ctx.login(sid(18));
    const other = await ctx.login(sid(19));
    const mine = await ctx.call("POST", "/orgs", { token: u.token, body: { name: "밴드 동아리", slug: "band" } });
    assert.equal((await ctx.call("PATCH", "/orgs/band", { token: other.token, body: { name: "남의 단체" } })).status, 403);
    assert.equal((await ctx.call("PATCH", "/orgs/band", { token: u.token, body: { name: " 가 " } })).body.code, "ORG_NAME_INVALID");
    assert.equal((await ctx.call("PATCH", "/orgs/nope", { token: u.token, body: { name: "없는 단체" } })).status, 404);

    const renamed = await ctx.call("PATCH", `/orgs/${mine.body.id}`, { token: u.token, body: { name: "  지스트  밴드 " } });
    assert.equal(renamed.status, 200);
    assert.deepEqual(renamed.body, { id: mine.body.id, slug: "band", name: "지스트 밴드", verified: false });
    assert.deepEqual((await audits("org.rename", u.id))[0].detail, { from: "밴드 동아리", to: "지스트 밴드", unverified: false });
    // 같은 이름이면 기록하지 않는다
    assert.equal((await ctx.call("PATCH", "/orgs/band", { token: u.token, body: { name: "지스트 밴드" } })).status, 200);
    assert.equal((await audits("org.rename", u.id)).length, 1);

    await ctx.call("POST", "/orgs/band/verify", { token: org.admin.token });
    // 시스템 관리자가 바꾸면 표시가 남고, 단체 관리자가 바꾸면 떨어진다
    assert.equal((await ctx.call("PATCH", "/orgs/band", { token: org.admin.token, body: { name: "GIST 밴드" } })).body.verified, true);
    const again = await ctx.call("PATCH", "/orgs/band", { token: u.token, body: { name: "총학생회" } });
    assert.deepEqual(again.body, { id: mine.body.id, slug: "band", name: "총학생회", verified: false });
    assert.deepEqual((await audits("org.rename", u.id))[1].detail, { from: "GIST 밴드", to: "총학생회", unverified: true });
    assert.equal((await ctx.prisma.organization.findUniqueOrThrow({ where: { id: mine.body.id } })).verifiedById, null);
  });

  it("시스템 관리자 계정은 SYSTEM_ADMIN_SUBS 로 정해진다", async () => {
    // 이 시험들이 기대는 전제: ADMIN_ID 로 로그인한 사람만 시스템 범위의 권한을 가진다
    const me = await ctx.call("GET", "/me", { token: (await ctx.login(ADMIN_ID, "관리자")).token });
    assert.ok(me.body.grants.some((g: { role: string; resourceType: string }) => g.role === "SYSTEM_ADMIN" && g.resourceType === "SYSTEM"));
  });
});
