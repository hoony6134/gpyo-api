import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import iconv from "iconv-lite";
import * as XLSX from "xlsx";
import { type Ctx, type Org, setupOrg, sid, startApp } from "./helpers.js";

const csvForm = (bytes: Uint8Array, name: string) => {
  const f = new FormData();
  f.append("file", new Blob([bytes]), name);
  return f;
};

describe("권한 (RBAC)", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const deniedCount = (action: string, actorId: string) => ctx.prisma.auditLog.count({ where: { action, actorId } });

  it("권한이 없는 사용자의 관리 요청은 403 이고 거부 사실이 감사 로그에 남는다", async () => {
    const u = await ctx.login(sid(1));
    const cases: [string, string, unknown, string][] = [
      ["POST", `/orgs/${org.orgId}/verify`, undefined, "org.verify.denied"],
      ["POST", `/orgs/${org.orgId}/groups`, { name: "명단" }, "group.manage.denied"],
      ["POST", `/orgs/${org.orgId}/elections`, {}, "election.create.denied"],
      ["GET", "/audit", undefined, "audit.view.denied"],
    ];
    for (const [method, path, body, action] of cases) {
      const r = await ctx.call(method, path, { token: u.token, body });
      assert.equal(r.status, 403, path);
      assert.equal(r.body.code, "FORBIDDEN");
      assert.equal(await deniedCount(action, u.id), 1, action);
    }
  });

  it("시스템 관리자는 조직을 만들 수 있지만 명단·선거 권한은 없다", async () => {
    const r = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: org.admin.token, body: { name: "명단" } });
    assert.equal(r.status, 403);
    const e = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: org.admin.token, body: {} });
    assert.equal(e.status, 403);
  });

  it("조직 범위의 역할은 그 조직의 명단·선거로 상속되고 다른 조직에는 미치지 않는다", async () => {
    const other = await ctx.call("POST", "/orgs", { token: org.admin.token, body: { slug: "council", name: "총학생회" } });
    assert.equal(other.status, 201);
    const mine = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: org.orgAdmin.token, body: { name: "상속 확인" } });
    assert.equal(mine.status, 201);
    const bySlug = await ctx.call("GET", "/orgs/house/groups", { token: org.orgAdmin.token });
    assert.equal(bySlug.status, 200);
    const theirs = await ctx.call("POST", `/orgs/${other.body.id}/groups`, { token: org.orgAdmin.token, body: { name: "남의 조직" } });
    assert.equal(theirs.status, 403);
  });

  it("개별 권한(ACL), 만료, 회수", async () => {
    const u = await ctx.login(sid(2));
    const group = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: org.orgAdmin.token, body: { name: "ACL 명단" } });
    const upload = () => ctx.call("POST", `/groups/${group.body.id}/versions`, { token: u.token, body: { rows: [{ studentId: sid(1), name: "김지스트" }] } });
    assert.equal((await upload()).status, 403);

    const g = await ctx.call("POST", "/grants", {
      token: org.orgAdmin.token,
      body: { userId: u.id, permission: "electorate.upload", resourceType: "GROUP", resourceId: group.body.id, expiresAt: new Date(ctx.clock.now().getTime() + 3_600_000).toISOString() },
    });
    assert.equal(g.status, 201);
    assert.equal((await upload()).status, 201);
    // 이 명단에만 걸린 권한이다: 같은 조직의 다른 일은 못 한다
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: u.token, body: { name: "x" } })).status, 403);
    // 명단을 올릴 수는 있어도 내용을 볼 권한(electorate.view)은 따로다
    assert.equal((await ctx.call("GET", `/groups/${group.body.id}/versions/1/members`, { token: u.token })).status, 403);

    ctx.clock.advance(2 * 3_600_000);
    assert.equal((await upload()).status, 403, "만료 뒤");
    ctx.clock.advance(-2 * 3_600_000);
    assert.equal((await upload()).status, 201);

    assert.equal((await ctx.call("DELETE", `/grants/${g.body.id}`, { token: org.orgAdmin.token })).status, 204);
    assert.equal((await upload()).status, 403, "회수 뒤");
  });

  it("자신이 가진 것보다 큰 권한은 줄 수 없다", async () => {
    const manager = await ctx.login(sid(3));
    const friend = await ctx.login(sid(4));
    // 명부 담당에게 grant.manage 만 따로 준다
    for (const body of [
      { userId: manager.id, role: "ROSTER_MANAGER", resourceType: "ORGANIZATION", resourceId: org.orgId },
      { userId: manager.id, permission: "grant.manage", resourceType: "ORGANIZATION", resourceId: org.orgId },
    ]) assert.equal((await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body })).status, 201);

    const ok = await ctx.call("POST", "/grants", { token: manager.token, body: { userId: friend.id, role: "ROSTER_MANAGER", resourceType: "ORGANIZATION", resourceId: org.orgId } });
    assert.equal(ok.status, 201);
    const tooMuch = await ctx.call("POST", "/grants", { token: manager.token, body: { userId: friend.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: org.orgId } });
    assert.equal(tooMuch.status, 403);
    assert.equal(tooMuch.body.code, "GRANT_EXCEEDS_OWN");
    // 조직 관리자가 시스템 관리자를 만들 수는 없다
    const sys = await ctx.call("POST", "/grants", { token: org.orgAdmin.token, body: { userId: friend.id, role: "SYSTEM_ADMIN", resourceType: "SYSTEM" } });
    assert.equal(sys.status, 403);
  });
});

describe("명단 올리기", () => {
  let ctx: Ctx;
  let org: Org;
  let groupId: string;
  const t = () => org.orgAdmin.token;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    groupId = (await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t(), body: { name: "2026-2 거주자" } })).body.id;
  });
  after(() => ctx.close());

  const csv = ["학번,이름,메일,하우스", `${sid(1)},김지스트,One@gm.gist.ac.kr,G`, `${sid(2)},이지스트,,I`, `${sid(3)},박지스트,three@gm.gist.ac.kr,G`].join("\r\n");

  it("UTF-8 csv (BOM 포함)", async () => {
    const r = await ctx.call("POST", `/groups/${groupId}/versions`, { token: t(), form: csvForm(Buffer.from("\ufeff" + csv, "utf8"), "거주자.csv") });
    assert.equal(r.status, 201);
    assert.equal(r.body.version, 1);
    assert.equal(r.body.memberCount, 3);
    assert.equal(r.body.summary, "+3, −0");
    assert.deepEqual(r.body.rejected, []);
    assert.match(r.body.contentHash, /^[0-9a-f]{64}$/);
    // 버전 목록은 분류별 인원을 함께 준다
    const listed = await ctx.call("GET", `/groups/${groupId}/versions`, { token: t() });
    assert.deepEqual(listed.body[0].categories, [{ category: "G", count: 2 }, { category: "I", count: 1 }]);
    const v = await ctx.prisma.groupVersion.findUniqueOrThrow({ where: { id: r.body.versionId } });
    assert.equal(v.fileName, "거주자.csv");
    assert.equal(v.source, "UPLOAD");
  });

  it("CP949 csv 도 같은 내용으로 읽는다", async () => {
    const bytes = iconv.encode(csv, "cp949");
    assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(bytes), "시험 파일이 정말 UTF-8 이 아니어야 한다");
    const dry = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), form: csvForm(bytes, "cp949.csv") });
    assert.equal(dry.status, 201);
    assert.equal(dry.body.version, null);
    assert.equal(dry.body.summary, "+0, −0", "앞 버전과 내용이 같다");
    const v1 = await ctx.prisma.groupVersion.findFirstOrThrow({ where: { groupId, version: 1 } });
    assert.equal(dry.body.contentHash, v1.contentHash);
    assert.equal(await ctx.prisma.groupVersion.count({ where: { groupId } }), 1, "dryRun 은 저장하지 않는다");

    const members = await ctx.call("GET", `/groups/${groupId}/versions/1/members?pageSize=2`, { token: t() });
    assert.equal(members.status, 200);
    assert.equal(members.body.total, 3);
    assert.deepEqual(members.body.items, [
      { studentId: sid(1), name: "김지스트", email: "one@gm.gist.ac.kr", category: "G" },
      { studentId: sid(2), name: "이지스트", email: null, category: "I" },
    ]);

    // 검색은 불러온 쪽이 아니라 명단 전체에서 한다: 한 쪽에 한 명씩만 받아도 뒤쪽 사람이 나온다
    const byId = await ctx.call("GET", `/groups/${groupId}/versions/1/members?pageSize=1&q=${sid(3)}`, { token: t() });
    assert.equal(byId.body.total, 1);
    assert.equal(byId.body.items[0].studentId, sid(3));
    const byName = await ctx.call("GET", `/groups/${groupId}/versions/1/members?pageSize=1&q=${encodeURIComponent("이지")}`, { token: t() });
    assert.deepEqual(byName.body.items.map((m: { studentId: string }) => m.studentId), [sid(2)]);
    assert.equal(byName.body.total, 1);
    const none = await ctx.call("GET", `/groups/${groupId}/versions/1/members?q=${encodeURIComponent("없는사람")}`, { token: t() });
    assert.equal(none.body.total, 0);
  });

  const sheet = [
    ["2026-2 하우스 거주자 명단"],
    [],
    ["Student ID", "Name", "Email", "House"],
    [Number(sid(1)), "김지스트", "one@gm.gist.ac.kr", "G"], // 숫자 셀로 저장된 학번
    [sid(3), "박지스트", "three@gm.gist.ac.kr", "S"],
    [sid(4), "최지스트", "", "T"],
  ];
  const workbook = (bookType: "xlsx" | "biff8"): Uint8Array => {
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet), "명단");
    return XLSX.write(wb, { type: "buffer", bookType });
  };

  it("xlsx: 머리글 위의 제목 행, 숫자 셀 학번, 앞 버전과의 차이", async () => {
    const r = await ctx.call("POST", `/groups/${groupId}/versions`, { token: t(), form: csvForm(workbook("xlsx"), "명단.xlsx") });
    assert.equal(r.status, 201);
    assert.equal(r.body.version, 2);
    assert.equal(r.body.memberCount, 3);
    assert.deepEqual(r.body.changes, { added: 1, removed: 1, changed: 1, emailCleared: 0 }); // +0004, −0002, 0003 은 하우스가 바뀜
    assert.equal(r.body.summary, "+1, −1, ~1");
  });

  it("xls (옛 엑셀 형식)", async () => {
    const r = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=1`, { token: t(), form: csvForm(workbook("biff8"), "명단.xls") });
    assert.equal(r.status, 201);
    assert.equal(r.body.memberCount, 3);
    assert.equal(r.body.summary, "+0, −0");
  });

  it("틀린 행은 사유와 함께 돌려주고 나머지만 받는다", async () => {
    const bad = [
      "학번,이름,메일,분류",
      `${sid(1)},김지스트,a@gm.gist.ac.kr,G`, // 2행: 정상
      `20251001,대학원생,b@gist.ac.kr,G`, // 3행: 학부생 학번이 아님
      `,이름만,c@gist.ac.kr,G`, // 4행: 학번 없음
      `${sid(1)},김지스트,a@gm.gist.ac.kr,G`, // 5행: 중복
      `${sid(5)},,d@gist.ac.kr,G`, // 6행: 이름 없음
      `${sid(6)},정지스트,not-an-email,G`, // 7행: 메일 형식
      `2025500,한자리부족,e@gist.ac.kr,G`, // 8행: 앞자리가 잘린 학번
      "",
      `${sid(7)},강지스트,,`, // 10행: 정상
    ].join("\n");
    const r = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), form: csvForm(Buffer.from(bad), "bad.csv") });
    assert.equal(r.status, 201);
    assert.equal(r.body.memberCount, 2);
    assert.deepEqual(r.body.rejected.map((x: { row: number; reason: string }) => [x.row, x.reason]), [
      [3, "INVALID_STUDENT_ID"], [4, "MISSING_STUDENT_ID"], [5, "DUPLICATE_STUDENT_ID"], [6, "MISSING_NAME"], [7, "INVALID_EMAIL"], [8, "INVALID_STUDENT_ID"],
    ]);
    assert.ok(r.body.rejected.every((x: { message: string }) => /[가-힣]/.test(x.message)));
  });

  it("JSON 행으로도 올릴 수 있다", async () => {
    const r = await ctx.call("POST", `/groups/${groupId}/versions`, {
      token: t(),
      body: { rows: [{ studentId: sid(1), name: "김지스트" }, { studentId: sid(1), name: "김지스트" }, { studentId: "x", name: "?" }, { studentId: sid(9), name: "신지스트", category: "C" }] },
    });
    assert.equal(r.status, 201);
    assert.equal(r.body.version, 3);
    assert.equal(r.body.memberCount, 2);
    assert.deepEqual(r.body.rejected.map((x: { row: number; reason: string }) => [x.row, x.reason]), [[2, "DUPLICATE_STUDENT_ID"], [3, "INVALID_STUDENT_ID"]]);
    assert.equal((await ctx.prisma.groupVersion.findUniqueOrThrow({ where: { id: r.body.versionId } })).source, "MANUAL");
  });

  it("읽을 수 없는 파일은 400", async () => {
    const cases: [Uint8Array, string, string][] = [
      [Buffer.from("이름,메일\n김지스트,a@gist.ac.kr"), "noheader.csv", "ROSTER_HEADER_NOT_FOUND"],
      [Buffer.from("hello"), "roster.pdf", "ROSTER_FILE_TYPE"],
      [Buffer.from("학번,이름\n"), "empty.csv", "ROSTER_EMPTY"],
      [Buffer.from("학번,이름\n20251001,대학원생"), "allbad.csv", "ROSTER_EMPTY"],
      [Buffer.from("PK\u0003\u0004 not really a zip"), "broken.xlsx", "ROSTER_FILE_UNREADABLE"],
    ];
    for (const [bytes, name, code] of cases) {
      const r = await ctx.call("POST", `/groups/${groupId}/versions`, { token: t(), form: csvForm(bytes, name) });
      assert.equal(r.status, 400, name);
      assert.equal(r.body.code, code, name);
    }
    assert.equal((await ctx.call("POST", `/groups/${groupId}/versions`, { token: t(), body: {} })).status, 400);
  });

  it("명단을 올리고 본 일은 감사 로그에 남고, 원본 파일은 해시만 남는다", async () => {
    const created = await ctx.prisma.auditLog.findMany({ where: { action: "roster.version.create", resourceId: groupId }, orderBy: { seq: "asc" } });
    assert.equal(created.length, 3);
    assert.match((created[0].detail as { fileHash: string }).fileHash, /^[0-9a-f]{64}$/);
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "roster.members.view", resourceId: groupId } }), 4, "쪽 보기 한 번과 검색 세 번");
    // 감사 로그에는 학번·이름을 적지 않는다
    const all = JSON.stringify(await ctx.prisma.auditLog.findMany({ select: { detail: true } }));
    assert.ok(!all.includes(sid(1)) && !all.includes("김지스트"));
  });
});
