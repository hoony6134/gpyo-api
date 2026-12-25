import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { ApiError } from "../src/common/errors.js";
import { checkOptionDetail, materialsOf, MAX_MATERIALS, parseMaterial } from "../src/elections/materials.js";
import { type Ctx, type Draft, freeze, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const POLICY = { kind: "POLICY", title: "정책자료집", url: "https://example.org/policy.pdf" };
const POSTER = { kind: "POSTER", title: "포스터", url: "https://example.org/poster.png" };

describe("참고 자료: 형식 확인", () => {
  it("제목은 앞뒤 공백을 떼고, 주소는 해석한 모양으로 저장한다", () => {
    assert.deepEqual(parseMaterial({ kind: "OTHER", title: "  공약 영상 ", url: " https://Example.org/a b".replace(" b", "%20b") + " ", extra: 1 }), {
      kind: "OTHER", title: "공약 영상", url: "https://example.org/a%20b",
    });
    assert.deepEqual(parseMaterial({ ...POLICY, title: "가".repeat(80) }), { ...POLICY, title: "가".repeat(80) });
  });

  it("https 가 아닌 주소는 받지 않는다", () => {
    const bad = [
      "javascript:alert(1)", "JaVaScRiPt:alert(1)", "data:text/html,<script>alert(1)</script>", "http://example.org/a.pdf",
      "//example.org/a.pdf", "example.org/a.pdf", "/a.pdf", "ftp://example.org/a", "file:///etc/passwd", "blob:https://example.org/1",
      "https:example.org", "https:/example.org", "https://", "https://user:pw@example.org/", "https://exa\nmple.org/", "https://example.org/a b",
      "java\tscript:alert(1)", "", "   ",
    ];
    for (const url of bad) assert.equal(typeof parseMaterial({ ...POLICY, url }), "string", url);
    assert.equal(typeof parseMaterial({ ...POLICY, url: "https://example.org/" + "a".repeat(2000) }), "string");
    assert.equal(typeof parseMaterial({ ...POLICY, url: "https://example.org/" + "a".repeat(2000 - 20) }), "object");
    // 한글 경로는 퍼센트 부호로 바뀌어 길어진다. 저장되는 길이로 센다.
    assert.equal(typeof parseMaterial({ ...POLICY, url: "https://example.org/" + "가".repeat(300) }), "string");
    assert.equal(typeof parseMaterial({ ...POLICY, url: 1 }), "string");
  });

  it("제목과 종류를 확인한다", () => {
    for (const title of ["", "   ", "가".repeat(81), undefined, 3]) assert.equal(typeof parseMaterial({ ...POLICY, title }), "string");
    for (const kind of ["VIDEO", "policy", "", undefined, null]) assert.equal(typeof parseMaterial({ ...POLICY, kind }), "string");
    for (const raw of [null, "https://example.org", [], 1]) assert.equal(typeof parseMaterial(raw), "string");
  });

  it("선택지의 detail: 자료만 해석하고 나머지 키는 그대로 둔다", () => {
    assert.equal(checkOptionDetail(undefined, "기호 1"), undefined);
    assert.deepEqual(checkOptionDetail({ affiliation: "새벽연대" }, "기호 1"), { affiliation: "새벽연대" });
    assert.deepEqual(checkOptionDetail({ affiliation: "새벽연대", materials: [POLICY, { ...POSTER, title: " 포스터 " }] }, "기호 1"), {
      affiliation: "새벽연대", materials: [POLICY, POSTER],
    });
    assert.deepEqual(checkOptionDetail({ materials: [] }, "기호 1"), { materials: [] });
    assert.deepEqual(checkOptionDetail({ materials: null }, "기호 1"), {});
    assert.deepEqual(checkOptionDetail({ materials: Array(MAX_MATERIALS).fill(POLICY) }, "기호 1")?.materials, Array(MAX_MATERIALS).fill(POLICY));

    const rejected = (detail: Record<string, unknown>) => {
      try {
        checkOptionDetail(detail, "기호 1");
      } catch (e) {
        assert.ok(e instanceof ApiError);
        assert.equal(e.getStatus(), 400);
        assert.equal(e.code, "INVALID_MATERIAL");
        return e.message;
      }
      return assert.fail("받으면 안 되는 자료를 받았다");
    };
    assert.match(rejected({ materials: Array(MAX_MATERIALS + 1).fill(POLICY) }), /「기호 1」.*10개까지/);
    assert.match(rejected({ materials: [POLICY, { ...POSTER, url: "http://example.org/p.png" }] }), /「기호 1」 2번째 자료: .*https/);
    assert.match(rejected({ materials: [{ ...POLICY, kind: "VIDEO" }] }), /1번째 자료: .*종류/);
    rejected({ materials: "https://example.org" });
    rejected({ materials: { 0: POLICY } });
  });

  it("저장된 값을 읽을 때도 규칙에 맞는 것만 내보낸다", () => {
    assert.deepEqual(materialsOf(null), []);
    assert.deepEqual(materialsOf({ affiliation: "새벽연대" }), []);
    assert.deepEqual(materialsOf({ materials: "x" }), []);
    assert.deepEqual(materialsOf({ materials: [POLICY, { ...POSTER, url: "javascript:alert(1)" }, null, POSTER] }), [POLICY, POSTER]);
  });
});

describe("참고 자료: 초안에 붙이고, 유권자에게 보이고, 선거 정의에는 넣지 않는다", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  const E = () => `/elections/${d.electionId}`;
  const contests = (first: unknown) => [
    {
      title: "하우스장", type: "SINGLE",
      options: [{ label: "김하늘", number: 1, detail: first }, { label: "박바다", number: 2, detail: { materials: [] } }, { label: "기권" }],
    },
    { title: "회칙 개정", type: "YES_NO" },
  ];

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, { count: 3, contests: contests({ affiliation: "새벽연대", materials: [{ ...POLICY, title: " 정책자료집 " }] }) });
  });
  after(() => ctx.close());

  it("잘못된 자료가 든 초안은 만들 수 없다", async () => {
    const ver = await ctx.prisma.groupVersion.findUniqueOrThrow({ where: { id: d.versionId } });
    const now = ctx.clock.now().getTime();
    const r = await ctx.call("POST", `/orgs/${org.orgId}/elections`, {
      token: org.orgAdmin.token,
      body: {
        title: "자료가 잘못된 선거", opensAt: new Date(now + 3_600_000).toISOString(), closesAt: new Date(now + 7_200_000).toISOString(),
        contests: contests({ materials: [{ ...POLICY, url: "javascript:alert(1)" }] }), rules: {}, groupVersionId: ver.id,
        turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET",
      },
    });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "INVALID_MATERIAL");
    assert.match(r.body.message, /「김하늘」 1번째 자료: 자료의 주소는 https:\/\/ 로 시작해야 합니다\./);
    assert.equal(await ctx.prisma.election.count(), 1);
  });

  it("초안을 고칠 때도 확인하고, 거부하면 앞의 내용이 그대로 남는다", async () => {
    const t = org.orgAdmin.token;
    for (const materials of [
      [{ ...POSTER, url: "http://example.org/poster.png" }],
      [{ ...POSTER, url: "data:image/png;base64,AAAA" }],
      [{ ...POSTER, kind: "VIDEO" }],
      [{ ...POSTER, title: " " }],
      [{ ...POSTER, title: "가".repeat(81) }],
      Array(11).fill(POSTER),
      "https://example.org/poster.png",
    ]) {
      const r = await ctx.call("PATCH", E(), { token: t, body: { contests: contests({ materials }) } });
      assert.equal(r.status, 400, JSON.stringify(materials).slice(0, 80));
      assert.equal(r.body.code, "INVALID_MATERIAL");
    }
    // 권한이 없는 사람은 자료도 바꿀 수 없다
    const voter = await ctx.login(sid(1));
    assert.equal((await ctx.call("PATCH", E(), { token: voter.token, body: { contests: contests({ materials: [POSTER] }) } })).status, 403);

    const admin = await ctx.call("GET", `${E()}/admin`, { token: t });
    assert.deepEqual(admin.body.contests[0].options.map((o: { detail: unknown }) => o.detail), [
      { affiliation: "새벽연대", materials: [POLICY] }, { materials: [] }, null,
    ]);

    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { contests: contests({ affiliation: "새벽연대", materials: [POLICY, POSTER] }) } })).status, 200);
  });

  it("초안에서도 개표 위원과 관리자는 자료를 본다", async () => {
    const r = await ctx.call("GET", E(), { token: d.trustees[0].token });
    assert.equal(r.status, 200);
    assert.equal(r.body.election, null);
    assert.deepEqual(r.body.contests, [
      {
        title: "하우스장", type: "SINGLE",
        options: [
          { label: "김하늘", number: 1, materials: [POLICY, POSTER] },
          { label: "박바다", number: 2, materials: [] },
          { label: "기권", number: null, materials: [] },
        ],
      },
      { title: "회칙 개정", type: "YES_NO", options: [{ label: "찬성", number: null, materials: [] }, { label: "반대", number: null, materials: [] }] },
    ]);
  });

  it("확정: 선거 정의(ElectionJson)와 투표함에는 자료가 들어가지 않는다", async () => {
    const election = await freeze(ctx, org, d);
    assert.deepEqual(Object.keys(election).sort(), ["allowRevote", "contests", "id", "issuerKey", "title", "trustees"]);
    assert.deepEqual(election.contests, [
      { title: "하우스장", options: ["김하늘", "박바다", "기권"] },
      { title: "회칙 개정", options: ["찬성", "반대"] },
    ]);
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    for (const dump of [JSON.stringify(ctx.box.registered.get(d.electionId)), JSON.stringify(e.electionJson)]) {
      assert.ok(!dump.includes("example.org"));
      assert.ok(!dump.includes("materials"));
      assert.ok(!dump.includes("새벽연대"));
    }

    // 선거인이 받는 선거 정보: 선거 정의는 그대로이고, 자료는 그 옆에 선택지 순서대로 온다
    const voter = await ctx.login(sid(1));
    const r = await ctx.call("GET", E(), { token: voter.token });
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.election, election);
    assert.deepEqual(r.body.contests.map((c: { options: { label: string }[] }) => c.options.map((o) => o.label)), election.contests.map((c) => c.options));
    assert.deepEqual(r.body.contests[0].options[0], { label: "김하늘", number: 1, materials: [POLICY, POSTER] });
    assert.ok(!JSON.stringify(r.body).includes("새벽연대"));
    // 명부에 없는 사람에게는 자료도 가지 않는다
    assert.equal((await ctx.call("GET", E(), { token: (await ctx.login(sid(9))).token })).status, 403);
  });

  it("확정한 뒤에는 자료를 바꿀 수 없다", async () => {
    const r = await ctx.call("PATCH", E(), { token: org.orgAdmin.token, body: { contests: contests({ materials: [] }) } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_DRAFT");
    const after = await ctx.call("GET", E(), { token: org.orgAdmin.token });
    assert.deepEqual(after.body.contests[0].options[0].materials, [POLICY, POSTER]);
  });

  it("규칙에 맞지 않게 저장된 값은 내보내지 않는다", async () => {
    const o = await ctx.prisma.option.findFirstOrThrow({ where: { label: "김하늘" } });
    await ctx.prisma.option.update({ where: { id: o.id }, data: { detail: { materials: [{ ...POLICY, url: "javascript:alert(1)" }, POSTER] } } });
    const r = await ctx.call("GET", E(), { token: org.orgAdmin.token });
    assert.deepEqual(r.body.contests[0].options[0].materials, [POSTER]);
  });
});
