import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ADMIN_ID, type Ctx, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const NOTE = "2026년 1학기 재학생 기준";
const CONTESTS = [{ title: "회칙 개정", type: "YES_NO" }];

describe("선거의 마지막 관리자", () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await startApp();
  });
  after(() => ctx.close());

  it("관리할 사람이 아무도 남지 않게 되는 회수는 막고, 단체 관리자가 있으면 회수된다", async () => {
    const admin = await ctx.login(ADMIN_ID, "관리자");
    const owner = await ctx.login(sid(999), "단체관리자");
    const org = await ctx.call("POST", "/orgs", { token: admin.token, body: { slug: "club", name: "동아리연합회" } });
    const grant = (userId: string, role: string, resourceType: string, resourceId: string, expiresAt?: string, token = admin.token) =>
      ctx.call("POST", "/grants", { token, body: { userId, role, resourceType, resourceId, ...(expiresAt ? { expiresAt } : {}) } });
    // 단체 관리자의 권한은 한 시간 뒤에 만료된다
    assert.equal((await grant(owner.id, "ORG_ADMIN", "ORGANIZATION", org.body.id, new Date(ctx.clock.now().getTime() + HOUR).toISOString())).status, 201);
    const now = ctx.clock.now().getTime();
    const el = await ctx.call("POST", `/orgs/${org.body.id}/elections`, {
      token: owner.token,
      body: {
        title: "대표 선출", opensAt: new Date(now + 10 * HOUR).toISOString(), closesAt: new Date(now + 20 * HOUR).toISOString(), contests: CONTESTS, rules: {},
        turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET", electorateMode: "OPEN", electorateTotal: 100, electorateNote: NOTE,
      },
    });
    assert.equal(el.status, 201, JSON.stringify(el.body));
    const a = await ctx.login(sid(1), "선거관리자1");
    const b = await ctx.login(sid(2), "선거관리자2");
    // 시스템 관리자에게는 선거 권한이 없어 줄 수 없다. 단체 관리자가 준다.
    const ga = await grant(a.id, "ELECTION_ADMIN", "ELECTION", el.body.id, undefined, owner.token);
    const gb = await grant(b.id, "ELECTION_ADMIN", "ELECTION", el.body.id, undefined, owner.token);
    assert.equal(gb.status, 201, JSON.stringify(gb.body));
    const list = async () => (await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${el.body.id}`, { token: admin.token })).body as { id: string; revokeBlockedBy: string | null }[];
    assert.deepEqual((await list()).map((g) => g.revokeBlockedBy), [null, null]);

    ctx.clock.advance(2 * HOUR);
    assert.deepEqual((await list()).map((g) => g.revokeBlockedBy), [null, null], "선거 관리자가 둘이면 하나는 회수할 수 있다");
    assert.equal((await ctx.call("DELETE", `/grants/${ga.body.id}`, { token: admin.token })).status, 204);
    assert.deepEqual((await list()).map((g) => [g.id, g.revokeBlockedBy]), [[gb.body.id, "LAST_ELECTION_ADMIN"]]);
    const last = await ctx.call("DELETE", `/grants/${gb.body.id}`, { token: admin.token });
    assert.equal(last.status, 409);
    assert.equal(last.body.code, "LAST_ELECTION_ADMIN");
    assert.equal((await ctx.prisma.grant.findUniqueOrThrow({ where: { id: gb.body.id } })).revokedAt, null);

    // 단체에 관리자가 다시 생기면 그 사람이 선거를 관리할 수 있으므로 회수된다
    const heir = await ctx.login(sid(3), "새 단체관리자");
    assert.equal((await grant(heir.id, "ORG_ADMIN", "ORGANIZATION", org.body.id)).status, 201);
    assert.deepEqual((await list()).map((g) => g.revokeBlockedBy), [null]);
    assert.equal((await ctx.call("DELETE", `/grants/${gb.body.id}`, { token: admin.token })).status, 204);
    // 참관인 같은 다른 역할은 이 규칙과 상관없다
    const obs = await grant(a.id, "OBSERVER", "ELECTION", el.body.id, undefined, heir.token);
    assert.equal(obs.status, 201, JSON.stringify(obs.body));
    assert.equal((await ctx.call("DELETE", `/grants/${obs.body.id}`, { token: admin.token })).status, 204);
  });
});
