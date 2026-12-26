import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { contentHash } from "../src/rosters/roster-parser.js";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
type User = { token: string; id: string };

/** 명부 담당(ROSTER_MANAGER)을 조직 범위로 지정한다 */
async function rosterManager(ctx: Ctx, org: Org, n: number): Promise<User> {
  const u = await ctx.login(sid(n), "명부담당");
  const g = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: u.id, role: "ROSTER_MANAGER", resourceType: "ORGANIZATION", resourceId: org.orgId } });
  assert.equal(g.status, 201);
  return u;
}

async function roster(ctx: Ctx, org: Org, name: string, rows: { studentId: string; name: string; category?: string }[]) {
  const g = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: org.orgAdmin.token, body: { name } });
  assert.equal(g.status, 201, JSON.stringify(g.body));
  const v = await ctx.call("POST", `/groups/${g.body.id}/versions`, { token: org.orgAdmin.token, body: { rows } });
  assert.equal(v.status, 201, JSON.stringify(v.body));
  return { groupId: g.body.id as string, versionId: v.body.versionId as string };
}

const electionBody = (ctx: Ctx, groupVersionId: string, title = "초안 선거") => {
  const opensAt = new Date(ctx.clock.now().getTime() + HOUR);
  return {
    title, opensAt: opensAt.toISOString(), closesAt: new Date(opensAt.getTime() + 24 * HOUR).toISOString(),
    contests: [{ title: "안건", type: "YES_NO" }], rules: { revote: false }, groupVersionId,
    turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET",
  };
};

/** 투표 → 조기 종료 → 개표 → 공표까지 */
async function finish(ctx: Ctx, org: Org, d: Draft, voters: number[]) {
  const election = await freeze(ctx, org, d);
  for (const n of voters) {
    const t = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
    assert.equal(t.res.status, 200);
    ctx.box.cast(d.electionId, t.token, t.signature!, [0]);
  }
  const admin = org.orgAdmin.token;
  assert.equal((await ctx.call("POST", `/elections/${d.electionId}/close`, { token: admin })).status, 200);
  ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
  assert.equal((await ctx.call("POST", `/elections/${d.electionId}/tally`, { token: admin })).status, 200);
  assert.equal((await ctx.call("POST", `/elections/${d.electionId}/publish`, { token: admin })).status, 200);
  return election;
}

const runnable = { opensInMs: -HOUR, trustees: 2, rules: { revote: false, allowEarlyClose: true }, contests: [{ title: "안건", type: "YES_NO" }] };

describe("명단 이름 바꾸기", () => {
  let ctx: Ctx;
  let org: Org;
  let manager: User;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    manager = await rosterManager(ctx, org, 800);
  });
  after(() => ctx.close());

  const names = async () => (await ctx.call("GET", `/orgs/${org.orgId}/groups`, { token: manager.token })).body.map((g: { name: string }) => g.name);

  it("명부 담당이 바꿀 수 있고, 앞뒤 공백은 떼며, 감사 로그에는 이름을 적지 않는다", async () => {
    const { groupId } = await roster(ctx, org, "거주자 명단", [{ studentId: sid(1), name: "김지스트" }]);
    const r = await ctx.call("PATCH", `/groups/${groupId}`, { token: manager.token, body: { name: "  2026-2   G하우스 거주자 " } });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { id: groupId, orgId: org.orgId, name: "2026-2 G하우스 거주자", latestVersion: 1 });
    assert.deepEqual(await names(), ["2026-2 G하우스 거주자"]);

    const rows = await ctx.prisma.auditLog.findMany({ where: { resourceType: "GROUP", resourceId: groupId, action: "group.rename" } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].actorId, manager.id);
    assert.deepEqual(rows[0].detail, { orgId: org.orgId });
    const all = JSON.stringify(await ctx.prisma.auditLog.findMany({ select: { action: true, detail: true } }));
    assert.ok(!all.includes("거주자"), "감사 로그 어디에도 명단 이름이 없어야 한다");

    // 같은 이름으로 다시 보내면 그대로 돌려주고 기록을 늘리지 않는다
    const again = await ctx.call("PATCH", `/groups/${groupId}`, { token: manager.token, body: { name: "2026-2 G하우스 거주자" } });
    assert.equal(again.status, 200);
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "group.rename", resourceId: groupId } }), 1);
  });

  it("이름 검증: 빈 이름, 너무 긴 이름, 같은 단체 안의 겹치는 이름, 없는 명단", async () => {
    const a = await roster(ctx, org, "가 명단", [{ studentId: sid(1), name: "김지스트" }]);
    await roster(ctx, org, "나 명단", [{ studentId: sid(1), name: "김지스트" }]);
    const patch = (id: string, name: unknown) => ctx.call("PATCH", `/groups/${id}`, { token: manager.token, body: { name } });

    assert.equal((await patch(a.groupId, "")).body.code, "VALIDATION_FAILED");
    assert.equal((await patch(a.groupId, 7)).body.code, "VALIDATION_FAILED");
    const blank = await patch(a.groupId, "   ");
    assert.equal(blank.status, 400);
    assert.equal(blank.body.code, "GROUP_NAME_INVALID");
    assert.equal((await patch(a.groupId, "가".repeat(101))).body.code, "GROUP_NAME_INVALID");
    assert.equal((await patch(a.groupId, ` ${"가".repeat(100)} `)).status, 200, "공백을 뺀 100자는 받는다");

    const dup = await patch(a.groupId, " 나  명단 ");
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, "GROUP_EXISTS");
    assert.equal((await patch("no-such-group", "이름")).status, 404);

    // 만들 때도 같은 규칙으로 다듬는다
    const made = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: manager.token, body: { name: " 나   명단 " } });
    assert.equal(made.status, 409);
    assert.equal(made.body.code, "GROUP_EXISTS");
    // 다른 단체에서는 같은 이름을 쓸 수 있다
    const other = await ctx.call("POST", "/orgs", { token: org.admin.token, body: { slug: "council", name: "총학생회" } });
    const otherAdmin = await ctx.login(sid(801), "다른단체");
    await ctx.call("POST", "/grants", { token: org.admin.token, body: { userId: otherAdmin.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: other.body.id } });
    const theirs = await ctx.call("POST", `/orgs/${other.body.id}/groups`, { token: otherAdmin.token, body: { name: "나 명단" } });
    assert.equal(theirs.status, 201);
    // 다른 단체의 관리자는 이 단체의 명단을 건드릴 수 없다
    for (const [method, body] of [["PATCH", { name: "남의 것" }], ["DELETE", undefined]] as const) {
      const r = await ctx.call(method, `/groups/${a.groupId}`, { token: otherAdmin.token, body });
      assert.equal(r.status, 403, method);
    }
  });

  it("group.manage 가 없으면 이름을 바꾸거나 지울 수 없고 거부가 기록된다", async () => {
    const { groupId } = await roster(ctx, org, "권한 확인", [{ studentId: sid(1), name: "김지스트" }]);
    const nobody = await ctx.login(sid(2));
    const electionAdmin = await ctx.login(sid(3));
    await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: electionAdmin.id, role: "ELECTION_ADMIN", resourceType: "ORGANIZATION", resourceId: org.orgId } });
    for (const u of [nobody, electionAdmin, org.admin]) {
      const before = await ctx.prisma.auditLog.count({ where: { action: "group.manage.denied", actorId: u.id, resourceId: groupId } });
      assert.equal((await ctx.call("PATCH", `/groups/${groupId}`, { token: u.token, body: { name: "빼앗기" } })).status, 403);
      assert.equal((await ctx.call("DELETE", `/groups/${groupId}`, { token: u.token })).status, 403);
      assert.equal((await ctx.call("DELETE", `/groups/${groupId}?dryRun=true`, { token: u.token })).status, 403);
      assert.equal(await ctx.prisma.auditLog.count({ where: { action: "group.manage.denied", actorId: u.id, resourceId: groupId } }), before + 3);
    }
    assert.equal((await ctx.call("PATCH", `/groups/${groupId}`, { body: { name: "로그인 없이" } })).status, 401);
    assert.equal((await ctx.call("DELETE", `/groups/${groupId}`)).status, 401);
    assert.equal((await ctx.prisma.group.findUniqueOrThrow({ where: { id: groupId } })).name, "권한 확인");
  });

  it("이름을 바꿔도 확정된 선거의 명부 해시·선거 정의·선거인 명부는 그대로고, 초안은 같은 명단을 가리킨다", async () => {
    const frozen = await setupDraft(ctx, org, { count: 4, trustees: 2, name: "확정에 쓴 명단" });
    const election = await freeze(ctx, org, frozen);
    const draft = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: org.orgAdmin.token, body: electionBody(ctx, frozen.versionId) });
    assert.equal(draft.status, 201);
    const snapshot = async () => ({
      election: await ctx.prisma.election.findUniqueOrThrow({ where: { id: frozen.electionId } }),
      electorate: await ctx.prisma.electorateEntry.findMany({ where: { electionId: frozen.electionId }, orderBy: { studentId: "asc" } }),
      version: await ctx.prisma.groupVersion.findUniqueOrThrow({ where: { id: frozen.versionId } }),
      box: structuredClone(ctx.box.registered.get(frozen.electionId)),
      detail: (await ctx.call("GET", `/elections/${frozen.electionId}/admin`, { token: org.orgAdmin.token })).body,
    });
    const before = await snapshot();
    assert.equal(JSON.stringify(before.election.electionJson).includes("확정에 쓴 명단"), false);

    const r = await ctx.call("PATCH", `/groups/${frozen.groupId}`, { token: manager.token, body: { name: "새 이름" } });
    assert.equal(r.status, 200);
    assert.deepEqual(await snapshot(), before);
    assert.deepEqual(ctx.box.registered.get(frozen.electionId)!.election, election);
    assert.equal(before.election.rosterHash, before.version.contentHash);

    const d = await ctx.call("GET", `/elections/${draft.body.id}/admin`, { token: org.orgAdmin.token });
    assert.equal(d.body.groupVersionId, frozen.versionId);
    assert.ok((await names()).includes("새 이름"));
  });
});

describe("명단 삭제", () => {
  let ctx: Ctx;
  let org: Org;
  let manager: User;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    manager = await rosterManager(ctx, org, 800);
  });
  after(() => ctx.close());

  const del = (groupId: string, dryRun = false) => ctx.call("DELETE", `/groups/${groupId}${dryRun ? "?dryRun=true" : ""}`, { token: manager.token });
  const stored = async (groupId: string, versionIds: string[]) => ({
    group: await ctx.prisma.group.count({ where: { id: groupId } }),
    versions: await ctx.prisma.groupVersion.count({ where: { groupId } }),
    members: await ctx.prisma.groupMember.count({ where: { versionId: { in: versionIds } } }),
  });

  it("아무 선거도 쓰지 않는 명단: 명단·버전·명단 행이 모두 지워지고, 건수만 기록된다", async () => {
    const g = await roster(ctx, org, "지울 명단", [{ studentId: sid(1), name: "지워질사람" }, { studentId: sid(2), name: "이지스트" }]);
    const v2 = await ctx.call("POST", `/groups/${g.groupId}/versions`, { token: org.orgAdmin.token, body: { rows: [{ studentId: sid(2), name: "이지스트" }, { studentId: sid(3), name: "박지스트" }, { studentId: sid(4), name: "최지스트" }] } });
    const versionIds = [g.versionId, v2.body.versionId];
    // 이 명단에만 걸린 권한
    const helper = await ctx.login(sid(5));
    const grant = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: helper.id, permission: "electorate.upload", resourceType: "GROUP", resourceId: g.groupId } });
    assert.equal(grant.status, 201);

    const dry = await del(g.groupId, true);
    assert.equal(dry.status, 200, JSON.stringify(dry.body));
    assert.deepEqual(dry.body, { id: g.groupId, deleted: false, versions: 2, memberCount: 3, memberRows: 5, detachedElections: 0, revokedGrants: 1 });
    assert.deepEqual(await stored(g.groupId, versionIds), { group: 1, versions: 2, members: 5 }, "dryRun 은 지우지 않는다");
    assert.equal(await ctx.prisma.auditLog.count({ where: { resourceId: g.groupId, action: { startsWith: "group.delete" } } }), 0);

    const r = await del(g.groupId);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { ...dry.body, deleted: true });
    assert.deepEqual(await stored(g.groupId, versionIds), { group: 0, versions: 0, members: 0 });
    assert.equal(await ctx.prisma.groupMember.count({ where: { name: "지워질사람" } }), 0);
    assert.ok((await ctx.prisma.grant.findUniqueOrThrow({ where: { id: grant.body.id } })).revokedAt, "명단에 걸린 권한은 회수된다");

    const log = await ctx.prisma.auditLog.findMany({ where: { resourceId: g.groupId, action: "group.delete" } });
    assert.equal(log.length, 1);
    assert.equal(log[0].actorId, manager.id);
    assert.deepEqual(log[0].detail, { orgId: org.orgId, versions: 2, memberRows: 5, versionIds: [...versionIds].reverse(), detachedElectionIds: [], revokedGrants: 1 });
    const text = JSON.stringify(log[0].detail);
    for (const personal of [sid(1), sid(2), "지워질사람", "이지스트", "지울 명단"]) assert.ok(!text.includes(personal), personal);

    // 지운 뒤: 목록에 없고, 조회·올리기·다시 지우기는 404, 같은 이름을 다시 쓸 수 있다
    const list = await ctx.call("GET", `/orgs/${org.orgId}/groups`, { token: manager.token });
    assert.ok(!list.body.some((x: { id: string }) => x.id === g.groupId));
    assert.equal((await ctx.call("GET", `/groups/${g.groupId}/versions`, { token: manager.token })).status, 404);
    assert.equal((await ctx.call("GET", `/groups/${g.groupId}/versions/2/members`, { token: manager.token })).status, 404);
    assert.equal((await ctx.call("POST", `/groups/${g.groupId}/versions`, { token: helper.token, body: { rows: [{ studentId: sid(1), name: "김지스트" }] } })).status, 404);
    assert.equal((await del(g.groupId)).status, 404);
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: org.orgAdmin.token, body: electionBody(ctx, g.versionId) })).status, 404, "지운 명단으로는 선거를 만들 수 없다");
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: manager.token, body: { name: "지울 명단" } })).status, 201);
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
  });

  it("초안이 가리키는 명단은 지울 수 없고, 막는 선거를 알려 준다. 초안을 다른 명단으로 바꾸면 지울 수 있다", async () => {
    const g = await roster(ctx, org, "초안이 쓰는 명단", [{ studentId: sid(1), name: "김지스트" }]);
    const spare = await roster(ctx, org, "옮겨 갈 명단", [{ studentId: sid(1), name: "김지스트" }]);
    const drafts = [];
    for (const title of ["첫 초안", "둘째 초안"]) {
      const e = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: org.orgAdmin.token, body: electionBody(ctx, g.versionId, title) });
      assert.equal(e.status, 201);
      drafts.push(e.body.id as string);
    }
    for (const dryRun of [true, false]) {
      const r = await del(g.groupId, dryRun);
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "ROSTER_IN_USE");
      assert.deepEqual(r.body.elections, [
        { id: drafts[0], title: "첫 초안", status: "DRAFT", reason: "DRAFT" },
        { id: drafts[1], title: "둘째 초안", status: "DRAFT", reason: "DRAFT" },
      ]);
      assert.match(r.body.message, /「첫 초안」, 「둘째 초안」/);
    }
    assert.deepEqual(await stored(g.groupId, [g.versionId]), { group: 1, versions: 1, members: 1 });
    // 거부는 실제로 지우려 했을 때만 기록한다 (dryRun 은 읽기)
    const denied = await ctx.prisma.auditLog.findMany({ where: { resourceId: g.groupId, action: "group.delete.denied" } });
    assert.equal(denied.length, 1);
    assert.deepEqual(denied[0].detail, { reason: "IN_USE", electionIds: drafts });

    for (const id of drafts) {
      assert.equal((await ctx.call("PATCH", `/elections/${id}`, { token: org.orgAdmin.token, body: { groupVersionId: spare.versionId } })).status, 200);
    }
    assert.equal((await del(g.groupId)).status, 200);
    for (const id of drafts) assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id } })).groupVersionId, spare.versionId);
  });

  it("확정·투표 중·종료·개표까지는 막고, 결과를 공표한 뒤에야 지울 수 있다", async () => {
    const d = await setupDraft(ctx, org, { ...runnable, count: 3, name: "진행 중인 선거의 명단" });
    const blocked = async (status: string) => {
      const r = await del(d.groupId);
      assert.equal(r.status, 409, status);
      assert.deepEqual(r.body.elections, [{ id: d.electionId, title: "제16대 G하우스장 선거", status, reason: status === "DRAFT" ? "DRAFT" : "IN_PROGRESS" }]);
    };
    await blocked("DRAFT");
    const election = await freeze(ctx, org, d);
    await blocked("OPEN");
    const t = await obtainToken(ctx, election, (await ctx.login(sid(1))).token);
    ctx.box.cast(d.electionId, t.token, t.signature!, [0]);
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token })).status, 200);
    await blocked("CLOSED");
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/tally`, { token: org.orgAdmin.token })).status, 200);
    await blocked("TALLIED");
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/publish`, { token: org.orgAdmin.token })).status, 200);
    const r = await del(d.groupId);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.detachedElections, 1);
  });

  it("아직 시작하지 않은 확정 선거(FROZEN)도 막는다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2, name: "곧 열릴 선거의 명단" });
    await freeze(ctx, org, d);
    const r = await del(d.groupId);
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.elections.map((e: { status: string; reason: string }) => [e.status, e.reason]), [["FROZEN", "IN_PROGRESS"]]);
  });

  it("끝난 선거의 기록은 명단을 지워도 그대로 남고 다시 확인할 수 있다", async () => {
    const members = [
      { studentId: sid(11), name: "가지스트", category: "G" }, { studentId: sid(12), name: "나지스트", category: "G" },
      { studentId: sid(13), name: "다지스트", category: "G" }, { studentId: sid(14), name: "라지스트", category: "I" },
    ];
    const d = await setupDraft(ctx, org, { ...runnable, members, categoryFilter: "G", name: "끝난 선거의 명단" });
    // 선거에 쓰지 않은 다른 버전에만 있는 사람
    const v2 = await ctx.call("POST", `/groups/${d.groupId}/versions`, { token: org.orgAdmin.token, body: { rows: [{ studentId: sid(15), name: "선거에없는사람" }] } });
    assert.equal(v2.status, 201);
    await finish(ctx, org, d, [11, 12]);

    const E = `/elections/${d.electionId}`;
    const voter = await ctx.login(sid(11));
    const snapshot = async () => ({
      election: await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId }, omit: { groupVersionId: true } }),
      electorate: await ctx.prisma.electorateEntry.findMany({ where: { electionId: d.electionId }, orderBy: { studentId: "asc" } }),
      result: await ctx.prisma.tallyResult.findUniqueOrThrow({ where: { electionId: d.electionId } }),
      issuerKey: await ctx.prisma.issuerKey.findUniqueOrThrow({ where: { electionId: d.electionId } }),
      trustees: await ctx.prisma.trustee.findMany({ where: { electionId: d.electionId }, orderBy: { index: "asc" } }),
      audit: await ctx.prisma.auditLog.findMany({ where: { resourceType: "ELECTION", resourceId: d.electionId }, orderBy: { seq: "asc" } }),
      published: (await ctx.call("GET", `${E}/result`)).body,
      detail: (await ctx.call("GET", E, { token: voter.token })).body,
      box: structuredClone(ctx.box.registered.get(d.electionId)),
      board: await ctx.box.getBoard(d.electionId),
    });
    const before = await snapshot();
    const adminBefore = (await ctx.call("GET", `${E}/admin`, { token: org.orgAdmin.token })).body;
    assert.equal(adminBefore.groupVersionId, d.versionId);
    assert.equal(before.electorate.length, 3);

    const r = await del(d.groupId);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body, { id: d.groupId, deleted: true, versions: 2, memberCount: 1, memberRows: 5, detachedElections: 1, revokedGrants: 0 });
    assert.deepEqual(await stored(d.groupId, [d.versionId, v2.body.versionId]), { group: 0, versions: 0, members: 0 });
    assert.equal(await ctx.prisma.groupMember.count({ where: { studentId: { in: [...members.map((m) => m.studentId), sid(15)] } } }), 0, "명단 쪽의 학번·이름은 남지 않는다");

    // 선거의 기록은 한 글자도 달라지지 않는다 (원본 명단을 가리키던 값만 비었다)
    assert.deepEqual(await snapshot(), before);
    const row = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.equal(row.groupVersionId, null);
    assert.equal(row.status, "PUBLISHED");
    assert.equal(row.categoryFilter, "G");
    const adminAfter = await ctx.call("GET", `${E}/admin`, { token: org.orgAdmin.token });
    assert.equal(adminAfter.status, 200);
    assert.deepEqual(adminAfter.body, { ...adminBefore, groupVersionId: null });

    // 공개한 명부 해시를 선거인 명부만으로 다시 계산할 수 있다
    const snapshotRows = before.electorate.filter((e) => e.source !== "APPROVAL");
    assert.equal(contentHash(snapshotRows), row.rosterHash);
    // 확정 기록에는 어느 명단 버전이었는지가 남아 있다
    const frozeWith = before.audit.find((a) => a.action === "election.freeze")!.detail as { groupVersionId: string; rosterHash: string };
    assert.equal(frozeWith.groupVersionId, d.versionId);
    assert.equal(frozeWith.rosterHash, row.rosterHash);
    // 감사 로그 체인이 이어지고, 삭제 기록에는 떼어 낸 선거의 id 만 있다
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "group.delete", resourceId: d.groupId } });
    assert.deepEqual((log.detail as { detachedElectionIds: string[] }).detachedElectionIds, [d.electionId]);
    assert.ok(!/2025\d{4}|지스트|선거에없는사람|끝난 선거의 명단/.test(JSON.stringify(log.detail)));
    // 끝난 선거의 유권자·참관 화면도 그대로 열린다
    assert.equal((await ctx.call("GET", "/elections", { token: voter.token })).body.some((e: { id: string }) => e.id === d.electionId), true);
    assert.equal((await ctx.call("GET", `/audit?electionId=${d.electionId}`, { token: org.orgAdmin.token })).status, 200);
  });

  it("끝난 선거와 초안이 같은 명단을 쓰면 초안 때문에 막히고, 끝난 선거는 건드리지 않는다", async () => {
    const d = await setupDraft(ctx, org, { ...runnable, count: 3, name: "함께 쓰는 명단" });
    await finish(ctx, org, d, [1]);
    const draft = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: org.orgAdmin.token, body: electionBody(ctx, d.versionId, "다음 선거") });
    const r = await del(d.groupId);
    assert.equal(r.status, 409);
    assert.deepEqual(r.body.elections, [{ id: draft.body.id, title: "다음 선거", status: "DRAFT", reason: "DRAFT" }]);
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).groupVersionId, d.versionId);
  });
});

describe("명단 삭제와 동시에 일어나는 일", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const t = () => org.orgAdmin.token;
  const sleep = (ms: number) => new Promise((ok) => setTimeout(ok, ms));
  /** 지워진 명단 버전을 가리키는 선거가 없고, 명단 없이 남은 초안도 없다 */
  const consistent = async (label: string) => {
    const dangling = await ctx.prisma.$queryRaw<{ id: string }[]>`
      SELECT e."id" FROM "Election" e LEFT JOIN "GroupVersion" v ON v."id" = e."groupVersionId"
      WHERE (e."groupVersionId" IS NOT NULL AND v."id" IS NULL) OR (e."groupVersionId" IS NULL AND e."status" = 'DRAFT')`;
    assert.deepEqual(dangling, [], label);
    const orphans = await ctx.prisma.$queryRaw<{ id: string }[]>`
      SELECT m."id" FROM "GroupMember" m LEFT JOIN "GroupVersion" v ON v."id" = m."versionId" WHERE v."id" IS NULL`;
    assert.deepEqual(orphans, [], label);
  };

  it("저장 중인(아직 커밋하지 않은) 초안이 있으면 삭제는 기다렸다가 거부된다", async () => {
    const g = await roster(ctx, org, "기다리는 명단", [{ studentId: sid(1), name: "김지스트" }]);
    let inserted!: () => void;
    let release!: () => void;
    const didInsert = new Promise<void>((ok) => (inserted = ok));
    const gate = new Promise<void>((ok) => (release = ok));
    const body = electionBody(ctx, g.versionId, "저장 중인 초안");
    const creating = ctx.prisma.$transaction(async (tx) => {
      const e = await tx.election.create({ data: { orgId: org.orgId, title: body.title, opensAt: body.opensAt, closesAt: body.closesAt, rules: {}, groupVersionId: g.versionId } });
      inserted();
      await gate;
      return e.id;
    }, { timeout: 20_000 });
    await didInsert;
    const deleting = ctx.call("DELETE", `/groups/${g.groupId}`, { token: t() });
    assert.equal(await Promise.race([deleting.then(() => "끝남"), sleep(500).then(() => "기다림")]), "기다림");
    release();
    const electionId = await creating;
    const r = await deleting;
    assert.equal(r.status, 409, JSON.stringify(r.body));
    assert.deepEqual(r.body.elections.map((e: { id: string }) => e.id), [electionId]);
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: electionId } })).groupVersionId, g.versionId);
    await consistent("커밋 뒤");
  });

  it("삭제와 초안 만들기가 겹치면 둘 중 하나만 된다", async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const g = await roster(ctx, org, `겹침 ${i}`, [{ studentId: sid(1), name: "김지스트" }]);
      const calls = [
        () => ctx.call("DELETE", `/groups/${g.groupId}`, { token: t() }),
        () => ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t(), body: electionBody(ctx, g.versionId, `겹친 초안 ${i}`) }),
      ];
      // 번갈아 가며 먼저 보낸다
      const [first, second] = i % 2 ? [calls[1](), calls[0]()] : [calls[0](), calls[1]()];
      const [a, b] = await Promise.all([first, second]);
      const [removed, created] = i % 2 ? [b, a] : [a, b];
      const outcome = `${removed.status}/${created.status}`;
      seen[outcome] = (seen[outcome] ?? 0) + 1;
      assert.ok(outcome === "200/404" || outcome === "409/201", `${i}: ${outcome} ${JSON.stringify([removed.body, created.body])}`);
      if (created.status === 201) {
        assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: created.body.id } })).groupVersionId, g.versionId);
        assert.deepEqual(removed.body.elections.map((e: { id: string }) => e.id), [created.body.id]);
      } else {
        assert.equal(await ctx.prisma.election.count({ where: { title: `겹친 초안 ${i}` } }), 0);
        assert.equal(await ctx.prisma.group.count({ where: { id: g.groupId } }), 0);
      }
      await consistent(`${i}: ${outcome}`);
    }
    console.log(`    삭제/만들기 결과: ${JSON.stringify(seen)}`);
  });

  it("삭제와 초안의 명단 바꾸기가 겹치면 둘 중 하나만 된다", async () => {
    const home = await roster(ctx, org, "원래 명단", [{ studentId: sid(1), name: "김지스트" }]);
    const seen: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const g = await roster(ctx, org, `옮길 곳 ${i}`, [{ studentId: sid(1), name: "김지스트" }]);
      const draft = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t(), body: electionBody(ctx, home.versionId, `옮기는 초안 ${i}`) });
      assert.equal(draft.status, 201);
      const calls = [
        () => ctx.call("DELETE", `/groups/${g.groupId}`, { token: t() }),
        () => ctx.call("PATCH", `/elections/${draft.body.id}`, { token: t(), body: { groupVersionId: g.versionId } }),
      ];
      const [first, second] = i % 2 ? [calls[1](), calls[0]()] : [calls[0](), calls[1]()];
      const [a, b] = await Promise.all([first, second]);
      const [removed, moved] = i % 2 ? [b, a] : [a, b];
      const outcome = `${removed.status}/${moved.status}`;
      seen[outcome] = (seen[outcome] ?? 0) + 1;
      assert.ok(outcome === "200/404" || outcome === "409/200", `${i}: ${outcome} ${JSON.stringify([removed.body, moved.body])}`);
      const row = await ctx.prisma.election.findUniqueOrThrow({ where: { id: draft.body.id } });
      assert.equal(row.groupVersionId, moved.status === 200 ? g.versionId : home.versionId, `${i}: ${outcome}`);
      await consistent(`${i}: ${outcome}`);
    }
    console.log(`    삭제/바꾸기 결과: ${JSON.stringify(seen)}`);
  });

  it("삭제와 새 버전 올리기가 겹쳐도 주인 없는 버전이 남지 않는다", async () => {
    for (let i = 0; i < 8; i++) {
      const g = await roster(ctx, org, `올리는 중 ${i}`, [{ studentId: sid(1), name: "김지스트" }]);
      const calls = [
        () => ctx.call("DELETE", `/groups/${g.groupId}`, { token: t() }),
        () => ctx.call("POST", `/groups/${g.groupId}/versions`, { token: t(), body: { rows: [{ studentId: sid(2), name: "이지스트" }] } }),
      ];
      const [first, second] = i % 2 ? [calls[1](), calls[0]()] : [calls[0](), calls[1]()];
      const [a, b] = await Promise.all([first, second]);
      const [removed, uploaded] = i % 2 ? [b, a] : [a, b];
      assert.equal(removed.status, 200, `${i}: ${JSON.stringify(removed.body)}`);
      assert.ok(uploaded.status === 201 || uploaded.status === 404, `${i}: ${uploaded.status} ${JSON.stringify(uploaded.body)}`);
      assert.equal(await ctx.prisma.groupVersion.count({ where: { groupId: g.groupId } }), 0);
      await consistent(`${i}`);
    }
  });
});
