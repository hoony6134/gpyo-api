import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { USER_LOOKUPS_PER_HOUR } from "../src/rbac/admin.controller.js";
import { type Ctx, freeze, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("선거별 권한", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  const open = async () => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, rules: { revote: false, allowEarlyClose: true } });
    await freeze(ctx, org, d);
    return { d, E: `/elections/${d.electionId}` };
  };
  const grant = (userId: string, role: string, electionId: string, token = t) =>
    ctx.call("POST", "/grants", { token, body: { userId, role, resourceType: "ELECTION", resourceId: electionId } });

  it("선거 하나에 준 심사 권한: 그 선거의 신청만 심사하고 설정·진행에는 손댈 수 없다", async () => {
    const one = await open();
    const two = await open();
    const reviewer = await ctx.login(sid(301), "심사자");
    // 권한을 받기 전에는 선거가 보이지 않는다
    assert.deepEqual((await ctx.call("GET", "/elections", { token: reviewer.token })).body, []);
    assert.equal((await ctx.call("GET", one.E, { token: reviewer.token })).status, 403);

    const g = await grant(reviewer.id, "ELIGIBILITY_REVIEWER", one.d.electionId);
    assert.equal(g.status, 201);

    // 목록에는 그 선거만, 관리 화면으로 들어갈 수 있다는 표시와 함께
    const list = await ctx.call("GET", "/elections", { token: reviewer.token });
    assert.deepEqual(list.body.map((x: { id: string; canManage: boolean; eligible: boolean }) => [x.id, x.canManage, x.eligible]), [[one.d.electionId, true, false]]);
    const detail = await ctx.call("GET", one.E, { token: reviewer.token });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.me.permissions, ["electorate.view", "eligibility.review"]);
    assert.equal((await ctx.call("GET", two.E, { token: reviewer.token })).status, 403);

    // 심사는 그 선거에서만
    const applicant = await ctx.login(sid(302), "신청자");
    const filed = await ctx.call("POST", `${one.E}/eligibility-requests`, { token: applicant.token, body: { reason: "명부에 없어요" } });
    assert.equal((await ctx.call("GET", `${one.E}/eligibility-requests`, { token: reviewer.token })).body.length, 1);
    assert.equal((await ctx.call("GET", `${two.E}/eligibility-requests`, { token: reviewer.token })).status, 403);
    assert.equal((await ctx.call("POST", `${one.E}/eligibility-requests/${filed.body.id}/approve`, { token: reviewer.token, body: {} })).status, 200);

    // 설정·진행·개표·권한은 막혀 있다
    for (const [method, path, body] of [
      ["GET", `${one.E}/admin`, undefined], ["PATCH", one.E, { title: "x" }], ["POST", `${one.E}/close`, {}],
      ["POST", `${one.E}/cancel`, { reason: "x" }], ["POST", `${one.E}/tally`, undefined], ["POST", `${one.E}/voter-list`, { reason: "x" }],
      ["GET", `/grants?resourceType=ELECTION&resourceId=${one.d.electionId}`, undefined],
    ] as const) {
      assert.equal((await ctx.call(method, path, { token: reviewer.token, body })).status, 403, `${method} ${path}`);
    }
    // 확정 뒤 선거인 제외는 심사 권한으로 한다
    assert.equal((await ctx.call("POST", `${one.E}/electorate/exclude`, { token: reviewer.token, body: { studentId: sid(4), reason: "휴학" } })).status, 200);
  });

  it("선거 하나의 관리자: 그 선거를 진행할 수 있지만 권한을 나눠 주지는 못한다", async () => {
    const one = await open();
    const two = await open();
    const manager = await ctx.login(sid(303), "선거관리자");
    assert.equal((await grant(manager.id, "ELECTION_ADMIN", one.d.electionId)).status, 201);
    assert.equal((await ctx.call("GET", `${one.E}/admin`, { token: manager.token })).status, 200);
    assert.equal((await ctx.call("GET", `${two.E}/admin`, { token: manager.token })).status, 403);
    assert.ok((await ctx.call("GET", one.E, { token: manager.token })).body.me.permissions.includes("election.cancel"));
    assert.equal((await ctx.call("POST", `${one.E}/close`, { token: manager.token, body: {} })).status, 200);
    assert.equal((await ctx.call("POST", `${two.E}/close`, { token: manager.token, body: {} })).status, 403);
    const other = await ctx.login(sid(304));
    assert.equal((await grant(other.id, "ELIGIBILITY_REVIEWER", one.d.electionId, manager.token)).status, 403);
  });

  it("조직 관리자가 선거별 권한을 주고, 보고, 거둔다. 선거 범위에 맞지 않는 역할은 줄 수 없다", async () => {
    const { d, E } = await open();
    const u = await ctx.login(sid(305), "오참관");
    for (const role of ["ORG_ADMIN", "ROSTER_MANAGER", "TRUSTEE"]) {
      const r = await grant(u.id, role, d.electionId);
      assert.equal(r.status, 400, role);
      assert.equal(r.body.code, "ROLE_NOT_FOR_ELECTION");
    }
    const ok = await grant(u.id, "OBSERVER", d.electionId);
    assert.equal(ok.status, 201);
    const list = await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${d.electionId}`, { token: t });
    assert.deepEqual(list.body.map((x: { role: string; user: { name: string; studentId: string } }) => [x.role, x.user.name, x.user.studentId]), [["OBSERVER", "오참관", sid(305)]]);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: u.token })).status, 200);

    assert.equal((await ctx.call("DELETE", `/grants/${ok.body.id}`, { token: u.token })).status, 403);
    assert.equal((await ctx.call("DELETE", `/grants/${ok.body.id}`, { token: t })).status, 204);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: u.token })).status, 403);
    assert.deepEqual((await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${d.electionId}`, { token: t })).body, []);
    const log = await ctx.prisma.auditLog.findMany({ where: { resourceType: "ELECTION", resourceId: d.electionId, action: { in: ["grant.create", "grant.revoke"] } }, orderBy: { seq: "asc" } });
    assert.deepEqual(log.map((x) => [x.action, x.actorId]), [["grant.create", org.orgAdmin.id], ["grant.revoke", org.orgAdmin.id]]);
  });

  it("사용자는 학번이나 이메일로 찾는다", async () => {
    const u = await ctx.login(sid(306), "한이메일");
    const byId = await ctx.call("GET", `/users?studentId=${sid(306)}`, { token: t });
    assert.deepEqual(byId.body.map((x: { id: string }) => x.id), [u.id]);
    const byEmail = await ctx.call("GET", `/users?email=${encodeURIComponent(`S${sid(306)}@GM.gist.ac.kr`)}`, { token: t });
    assert.deepEqual(byEmail.body.map((x: { id: string; name: string }) => [x.id, x.name]), [[u.id, "한이메일"]]);
    assert.deepEqual((await ctx.call("GET", "/users?email=nobody%40gm.gist.ac.kr", { token: t })).body, []);
    assert.equal((await ctx.call("GET", "/users", { token: t })).status, 400);
    assert.equal((await ctx.call("GET", `/users?email=${encodeURIComponent(`s${sid(306)}@gm.gist.ac.kr`)}`, { token: u.token })).status, 403);
    // 답에는 내부 id 와 이름, 그리고 찾을 때 넣은 값만 있다
    assert.deepEqual(byId.body, [{ id: u.id, name: "한이메일", email: "", studentId: sid(306) }]);
    assert.deepEqual(byEmail.body, [{ id: u.id, name: "한이메일", email: `s${sid(306)}@gm.gist.ac.kr`, studentId: null }]);
  });

  it("사용자 찾기: 권한을 주거나 선거를 고칠 수 있는 사람만, 한 시간에 정해진 횟수까지만", async () => {
    const { d } = await open();
    const lookups = (actorId: string, action = "user.lookup") => ctx.prisma.auditLog.count({ where: { actorId, action } });
    const find = (token: string, n: number) => ctx.call("GET", `/users?studentId=${sid(n)}`, { token });
    // 참관인·자격 심사자의 권한으로는 찾을 수 없다
    const observer = await ctx.login(sid(307), "오참관");
    assert.equal((await grant(observer.id, "OBSERVER", d.electionId)).status, 201);
    assert.equal((await find(observer.token, 306)).status, 403);
    // 누구나 단체를 만들 수 있으므로, 확인되지 않은 단체의 권한으로는 한 시간에 30번까지만
    const student = await ctx.login(sid(308), "아무개");
    assert.equal((await ctx.call("POST", "/orgs", { token: student.token, body: { name: "아무 단체" } })).status, 201);
    for (let i = 0; i < USER_LOOKUPS_PER_HOUR.other; i++) assert.equal((await find(student.token, 400 + i)).status, 200, String(i));
    // 한꺼번에 보내도 넘지 못한다
    const burst = await Promise.all(Array.from({ length: 8 }, (_, i) => find(student.token, 500 + i)));
    assert.deepEqual(burst.map((r) => [r.status, r.body.code]), Array.from({ length: 8 }, () => [429, "TOO_MANY_LOOKUPS"]));
    assert.equal(await lookups(student.id), USER_LOOKUPS_PER_HOUR.other);
    assert.equal(await lookups(student.id, "user.lookup.denied"), 1, "거부 기록은 한 시간에 한 줄");
    ctx.clock.advance(61 * 60_000);
    assert.equal((await find(student.token, 306)).status, 200);
    // 확인된 단체의 관리자는 더 많이 찾을 수 있다
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
    for (let i = 0; i <= USER_LOOKUPS_PER_HOUR.other; i++) assert.equal((await find(t, 400 + i)).status, 200, String(i));
    assert.equal((await ctx.call("DELETE", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
  });
});
