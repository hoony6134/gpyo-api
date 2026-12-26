import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { trusteeKeygen } from "gpyo-crypto";
import { type Ctx, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("단체 없이 만드는 투표", () => {
  let ctx: Ctx;
  let org: Org;
  let next = 300;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const person = (name: string) => ctx.login(sid(next++), name);
  const body = (o: Record<string, unknown> = {}) => {
    const opensAt = new Date(ctx.clock.now().getTime() - HOUR);
    return {
      title: "축제 이름 정하기", opensAt: opensAt.toISOString(), closesAt: new Date(opensAt.getTime() + 10 * HOUR).toISOString(),
      contests: [{ title: "이름", type: "SINGLE", options: [{ label: "하나" }, { label: "둘" }] }],
      rules: { revote: false }, turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "OPEN",
      electorateMode: "OPEN", electorateTotal: 40, electorateNote: "2026년 1학기 재학생 기준", ...o,
    };
  };
  const make = async (token: string, o: Record<string, unknown> = {}): Promise<string> => {
    const r = await ctx.call("POST", "/me/elections", { token, body: body(o) });
    assert.equal(r.status, 201, JSON.stringify(r.body));
    return r.body.id;
  };
  const freeze = async (token: string, id: string) => {
    const r = await ctx.call("POST", `/elections/${id}/freeze`, { token });
    assert.equal(r.status, 200, JSON.stringify(r.body));
  };
  const spaceOf = (userId: string) => ctx.prisma.organization.findMany({ where: { personalOwnerId: userId } });
  const listed = async (token: string, id: string) =>
    (await ctx.call("GET", "/elections", { token })).body.find((e: { id: string }) => e.id === id);

  it("단체가 없는 사람이 만들고, 비밀투표를 끝까지 준비해 다른 사람이 참여한다", async () => {
    assert.equal((await ctx.call("POST", "/me/elections", { body: body() })).status, 401);
    const u = await person("김지스트");
    const id = await make(u.token, { ballotType: "SECRET" });
    const E = `/elections/${id}`;
    const admin = await ctx.call("GET", `${E}/admin`, { token: u.token });
    assert.equal(admin.status, 200, JSON.stringify(admin.body));
    assert.deepEqual(admin.body.org, { name: "김지스트", verified: false, personal: true });
    assert.equal((await ctx.call("PATCH", E, { token: u.token, body: { title: "축제 이름" } })).status, 200);

    // 만든 사람 혼자서는 표를 열 수 없어야 한다: 위원이 한 명이거나, 만든 사람만 위원이면 확정되지 않는다
    const trustee = await person("박위원");
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: u.token, body: { userIds: [u.id] } })).status, 200);
    assert.equal((await ctx.call("POST", `${E}/trustees/me/key`, { token: u.token, body: trusteeKeygen(id, 0).pub })).status, 200);
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: u.token })).body.code, "TOO_FEW_TRUSTEES");
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: u.token, body: { userIds: [u.id, trustee.id] } })).status, 200);
    assert.equal((await ctx.call("POST", `${E}/trustees/me/key`, { token: trustee.token, body: trusteeKeygen(id, 1).pub })).status, 200);
    await freeze(u.token, id);

    const voter = await person("이유권");
    const detail = await ctx.call("GET", E, { token: voter.token });
    assert.deepEqual(detail.body.org, { name: "김지스트", verified: false, personal: true });
    // 목록에는 저절로 나오지 않다가, 참여하면 나온다
    assert.equal(await listed(voter.token, id), undefined);
    assert.equal((await obtainToken(ctx, ctx.box.registered.get(id)!.election, voter.token)).res.status, 200);
    assert.deepEqual((await listed(voter.token, id)).org, { name: "김지스트", verified: false, personal: true });
    // 만든 사람에게는 늘 보이고 관리할 수 있다
    const mine = await listed(u.token, id);
    assert.equal(mine.canManage, true);
  });

  it("명부가 있는 선거는 거절하고, 아무것도 만들지 않는다", async () => {
    const u = await person("최명부");
    const d = await setupDraft(ctx, org, { count: 2, trustees: 0 });
    for (const o of [{ electorateMode: "ROSTER" }, { electorateMode: undefined }, { electorateMode: "ROSTER", groupVersionId: d.versionId }]) {
      const r = await ctx.call("POST", "/me/elections", { token: u.token, body: body(o) });
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, "PERSONAL_OPEN_ONLY");
      assert.match(r.body.message, /단체를 골라 주세요/);
    }
    // 초안이 잘못된 요청도 개인 공간을 남기지 않는다
    assert.equal((await ctx.call("POST", "/me/elections", { token: u.token, body: body({ electorateTotal: 0 }) })).status, 400);
    assert.equal((await spaceOf(u.id)).length, 0);

    const id = await make(u.token);
    const p = await ctx.call("PATCH", `/elections/${id}`, { token: u.token, body: { electorateMode: "ROSTER", groupVersionId: d.versionId } });
    assert.equal(p.status, 400);
    assert.equal(p.body.code, "PERSONAL_OPEN_ONLY");
    // 방식을 적지 않고 명단만 보내도 명부 선거가 되지 않는다
    await ctx.call("PATCH", `/elections/${id}`, { token: u.token, body: { groupVersionId: d.versionId } });
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id } });
    assert.deepEqual([e.electorateMode, e.groupVersionId], ["OPEN", null]);
  });

  it("단체 수 한도에 들어가지 않는다", async () => {
    const u = await person("정한도");
    await ctx.prisma.user.update({ where: { id: u.id }, data: { orgQuota: 1 } });
    await make(u.token);
    assert.equal((await ctx.call("GET", "/org-quota-requests/mine", { token: u.token })).body.used, 0);
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: { name: "보드게임 동아리" } })).status, 201);
    // 한도를 다 쓴 뒤에도 만들 수 있다
    assert.equal((await ctx.call("POST", "/orgs", { token: u.token, body: { name: "등산 동아리" } })).status, 403);
    await make(u.token);
    assert.equal((await ctx.call("GET", "/org-quota-requests/mine", { token: u.token })).body.used, 1);
    assert.equal((await ctx.call("POST", "/org-quota-requests", { token: u.token, body: { requested: 5, reason: "동아리를 더 만들려고요" } })).status, 201);
    const review = (await ctx.call("GET", "/org-quota-requests", { token: org.admin.token })).body.find((r: { user: { id: string } }) => r.user.id === u.id);
    assert.equal(review.user.used, 1);
  });

  it("개인 공간은 단체로 나오지 않고, 단체에 하는 일을 할 수 없다", async () => {
    const u = await person("한공간");
    const other = await person("다른이");
    await make(u.token);
    const [space] = await spaceOf(u.id);
    const orgs = (await ctx.call("GET", "/orgs", { token: u.token })).body;
    assert.ok(orgs.some((o: { id: string }) => o.id === org.orgId));
    assert.ok(!orgs.some((o: { id: string }) => o.id === space.id));

    const me = (await ctx.call("GET", "/me", { token: u.token })).body;
    assert.deepEqual(me.grants, []);
    assert.equal(me.personalSpace, true);
    assert.equal((await ctx.call("GET", "/me", { token: other.token })).body.personalSpace, false);

    const grant = await ctx.prisma.grant.findFirstOrThrow({ where: { userId: u.id, resourceId: space.id } });
    for (const token of [u.token, org.admin.token]) {
      for (const ref of [space.id, space.slug]) {
        const tries = [
          ctx.call("PATCH", `/orgs/${ref}`, { token, body: { name: "총학생회" } }),
          ctx.call("GET", `/orgs/${ref}/groups`, { token }),
          ctx.call("POST", `/orgs/${ref}/groups`, { token, body: { name: "명단" } }),
          ctx.call("POST", `/orgs/${ref}/elections`, { token, body: body() }),
          ctx.call("GET", `/grants?resourceType=ORGANIZATION&resourceId=${ref}`, { token }),
          ctx.call("POST", "/grants", { token, body: { userId: other.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: ref } }),
        ];
        assert.deepEqual((await Promise.all(tries)).map((r) => r.status), [404, 404, 404, 404, 404, 404]);
      }
      assert.equal((await ctx.call("DELETE", `/grants/${grant.id}`, { token })).status, 404);
    }
    assert.equal((await ctx.call("POST", `/orgs/${space.id}/verify`, { token: org.admin.token })).status, 404);
    // 코드가 실수해도 DB 가 막는다
    await assert.rejects(ctx.prisma.organization.update({ where: { id: space.id }, data: { verifiedAt: new Date() } }));
    await assert.rejects(ctx.prisma.organization.update({ where: { id: space.id }, data: { personalOwnerId: null } }));
  });

  it("선거 하나에 건 권한은 줄 수 있고, 만든 사람이 남아 있어 마지막 선거 관리자도 회수된다", async () => {
    const u = await person("오관리");
    const helper = await person("도우미");
    const id = await make(u.token);
    const g = await ctx.call("POST", "/grants", { token: u.token, body: { userId: helper.id, role: "ELECTION_ADMIN", resourceType: "ELECTION", resourceId: id } });
    assert.equal(g.status, 201, JSON.stringify(g.body));
    assert.equal((await ctx.call("GET", `/elections/${id}/admin`, { token: helper.token })).status, 200);
    const list = await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${id}`, { token: u.token });
    assert.deepEqual(list.body.map((x: { id: string; revokeBlockedBy: string | null }) => [x.id, x.revokeBlockedBy]), [[g.body.id, null]]);
    assert.equal((await ctx.call("DELETE", `/grants/${g.body.id}`, { token: u.token })).status, 204);
    assert.equal((await ctx.call("GET", `/elections/${id}/admin`, { token: helper.token })).status, 403);
  });

  it("두 번째 투표도 같은 개인 공간에 담기고, 한꺼번에 만들어도 개인 공간은 하나다", async () => {
    const u = await person("강동시");
    const made = await Promise.all(Array.from({ length: 5 }, () => make(u.token)));
    const later = await make(u.token);
    const spaces = await spaceOf(u.id);
    assert.equal(spaces.length, 1);
    const rows = await ctx.prisma.election.findMany({ where: { id: { in: [...made, later] } }, select: { orgId: true } });
    assert.equal(rows.length, 6);
    assert.ok(rows.every((e) => e.orgId === spaces[0].id));
    assert.equal(await ctx.prisma.grant.count({ where: { userId: u.id } }), 1);
    const actions = (await ctx.prisma.auditLog.findMany({ where: { actorId: u.id }, select: { action: true } })).map((a) => a.action);
    assert.equal(actions.filter((a) => a === "personal.create").length, 1);
    assert.equal(actions.filter((a) => a === "grant.create").length, 1);
    assert.equal(actions.filter((a) => a === "election.create").length, 6);
    // 다른 사람은 자기 공간을 따로 갖는다
    const v = await person("남다른");
    await make(v.token);
    assert.notEqual((await spaceOf(v.id))[0].id, spaces[0].id);
    assert.equal((await ctx.call("GET", `/elections/${later}/admin`, { token: v.token })).status, 403);
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
  });

  it("공개 범위가 그대로 지켜지고, 모르는 사람의 목록에는 나오지 않는다", async () => {
    const u = await person("문공개");
    const stranger = await person("서행인");
    const want = { PUBLIC: 200, MEMBERS: 401, ELECTORATE: 404 } as const;
    for (const [visibility, anonymous] of Object.entries(want)) {
      const id = await make(u.token, { visibility, turnoutVisibility: "PUBLIC" });
      // 초안은 만든 사람에게만 보인다
      assert.equal((await ctx.call("GET", `/elections/${id}`, { token: stranger.token })).status, 403, `${visibility} 초안`);
      await freeze(u.token, id);
      assert.equal((await ctx.call("GET", `/elections/${id}/turnout`)).status, anonymous, `${visibility} 로그인 안 함`);
      // 주소를 받아 로그인한 사람은 누구나 선거인이다
      assert.equal((await ctx.call("GET", `/elections/${id}`, { token: stranger.token })).status, 200, `${visibility} 주소로 들어옴`);
      assert.equal(await listed(stranger.token, id), undefined, `${visibility} 목록`);
      assert.ok(await listed(u.token, id));
    }
  });
});
