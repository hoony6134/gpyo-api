import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { visibilityVerdict } from "../src/elections/visibility.js";
import { type Ctx, freeze, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const VIS = ["PUBLIC", "MEMBERS", "ELECTORATE"] as const;
type Vis = (typeof VIS)[number];
type Who = "anonymous" | "outsider" | "elector" | "excluded" | "trustee" | "manager" | "observer" | "systemAdmin";
const WHO: Who[] = ["anonymous", "outsider", "elector", "excluded", "trustee", "manager", "observer", "systemAdmin"];

describe("visibilityVerdict", () => {
  const none = { loggedIn: false, elector: false, trustee: false, manager: false };
  it("PUBLIC 은 누구나 본다", () => {
    assert.equal(visibilityVerdict("PUBLIC", none), "ok");
  });
  it("MEMBERS 는 로그인하면 보고, 로그인하지 않았으면 로그인을 청한다", () => {
    assert.equal(visibilityVerdict("MEMBERS", none), "login");
    assert.equal(visibilityVerdict("MEMBERS", { ...none, loggedIn: true }), "ok");
  });
  it("ELECTORATE 는 선거인·개표 위원·관리자만 보고, 나머지에게는 로그인했든 아니든 감춘다", () => {
    assert.equal(visibilityVerdict("ELECTORATE", none), "hidden");
    assert.equal(visibilityVerdict("ELECTORATE", { ...none, loggedIn: true }), "hidden");
    for (const k of ["elector", "trustee", "manager"] as const) assert.equal(visibilityVerdict("ELECTORATE", { ...none, loggedIn: true, [k]: true }), "ok", k);
  });
});

describe("선거의 공개 범위", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  /** 공개 범위마다 하나씩: 기명투표로 치러 결과까지 공표한 명부 선거 */
  const published = {} as Record<Vis, { id: string; E: string }>;
  /** 공개 범위마다 하나씩: 투표가 끝난 명부 없는 선거 (공표 전) */
  const openMode = {} as Record<Vis, { id: string; E: string }>;
  const tokens = {} as Record<Who, string | undefined>;
  const MISSING = "/elections/clxxxxxxxxxxxxxxxxxxxxxxxx";

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
    tokens.anonymous = undefined;
    tokens.outsider = (await ctx.login(sid(700), "바깥사람")).token;
    tokens.elector = (await ctx.login(sid(1), "선거인1")).token;
    tokens.excluded = (await ctx.login(sid(5), "선거인5")).token;
    tokens.manager = t;
    tokens.systemAdmin = org.admin.token;
    const observer = await ctx.login(sid(701), "오참관");
    tokens.observer = observer.token;

    for (const v of VIS) {
      const d = await setupDraft(ctx, org, {
        count: 5, trustees: 2, ballotType: "OPEN", turnoutVisibility: "PUBLIC", opensInMs: -HOUR, durationMs: 2 * HOUR,
        contests: [{ title: "회칙 개정", type: "YES_NO" }],
      });
      const E = `/elections/${d.electionId}`;
      // 공개 범위는 초안에서 PATCH 로 정한다
      assert.equal((await ctx.call("PATCH", E, { token: t, body: { visibility: v } })).status, 200);
      assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
      tokens.trustee = d.trustees[0].token;
      assert.equal((await ctx.call("POST", "/grants", { token: t, body: { userId: observer.id, role: "OBSERVER", resourceType: "ELECTION", resourceId: d.electionId } })).status, 201);
      assert.equal((await ctx.call("POST", `${E}/open-ballot`, { token: tokens.elector, body: { choices: [0] } })).status, 200);
      assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(5), reason: "휴학" } })).status, 200);
      published[v] = { id: d.electionId, E };

      const opensAt = new Date(ctx.clock.now().getTime() - HOUR);
      const el = await ctx.call("POST", `/orgs/${org.orgId}/elections`, {
        token: t,
        body: {
          title: "학생총회 소집 요구", opensAt: opensAt.toISOString(), closesAt: new Date(opensAt.getTime() + 2 * HOUR).toISOString(),
          contests: [{ title: "소집", type: "YES_NO" }], rules: { revote: false }, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10, ballotType: "OPEN",
          electorateMode: "OPEN", electorateTotal: 40, electorateNote: "2026년 1학기 재학생 기준", visibility: v,
        },
      });
      assert.equal(el.status, 201, JSON.stringify(el.body));
      assert.equal((await ctx.call("POST", `/elections/${el.body.id}/freeze`, { token: t })).status, 200);
      openMode[v] = { id: el.body.id, E: `/elections/${el.body.id}` };
    }
    ctx.clock.advance(3 * HOUR);
    for (const v of VIS) {
      assert.equal((await ctx.call("POST", `${published[v].E}/tally`, { token: t })).status, 200);
      assert.equal((await ctx.call("POST", `${published[v].E}/publish`, { token: t })).status, 200);
      assert.equal((await ctx.call("POST", `${openMode[v].E}/close-unopened`, { token: t, body: { reason: "개표 기준 미달" } })).status, 200);
    }
  });
  after(() => ctx.close());

  const get = (path: string, who: Who) => ctx.call("GET", path, { token: tokens[who] });

  /** 로그인 없이 부를 수 있는 경로: 공개 범위를 지나면 200 */
  const PUBLIC_ROUTES = ["/turnout", "/closing", "/result", "/eligibility-requests/summary"];
  const publicExpected = (v: Vis, who: Who): number => {
    if (v === "PUBLIC") return 200;
    if (v === "MEMBERS") return who === "anonymous" ? 401 : 200;
    return who === "anonymous" || who === "outsider" ? 404 : 200;
  };

  for (const v of VIS) {
    for (const route of PUBLIC_ROUTES) {
      it(`${v} GET ${route}: 사람마다`, async () => {
        for (const who of WHO) {
          const r = await get(published[v].E + route, who);
          assert.equal(r.status, publicExpected(v, who), `${who}: ${JSON.stringify(r.body)}`);
          if (r.status !== 200) {
            // 거절하는 답에는 선거에 관한 것이 하나도 없다: 제목, 투표함 주소, 게시판 해시
            assert.deepEqual(Object.keys(r.body).sort(), ["code", "message"]);
            assert.equal(r.body.code, r.status === 401 ? "UNAUTHORIZED" : "NOT_FOUND");
            assert.ok(!JSON.stringify(r.body).includes("하우스장") && !JSON.stringify(r.body).includes("box.example"));
          } else if (route !== "/eligibility-requests/summary") assert.equal(r.body.visibility, v);
        }
      });
    }

    it(`${v} GET /participants/summary (명부 없는 선거): 로그인한 학생은 모두 선거인이다`, async () => {
      for (const who of ["anonymous", "outsider", "elector", "manager", "systemAdmin"] as Who[]) {
        const r = await get(`${openMode[v].E}/participants/summary`, who);
        const want = who !== "anonymous" || v === "PUBLIC" ? 200 : v === "MEMBERS" ? 401 : 404;
        assert.equal(r.status, want, `${who}: ${JSON.stringify(r.body)}`);
      }
      // 같은 선거의 다른 공개 경로도 같은 문을 지난다
      for (const route of ["/result", "/turnout", "/closing", "/eligibility-requests/summary"]) {
        assert.equal((await get(openMode[v].E + route, "anonymous")).status, v === "PUBLIC" ? 200 : v === "MEMBERS" ? 401 : 404, route);
        assert.equal((await get(openMode[v].E + route, "outsider")).status, 200, route);
      }
    });

    it(`${v} GET 선거 상세: 공개 범위를 지난 뒤에는 원래 규칙(선거인·위원·관리자) 그대로다`, async () => {
      const want: Record<Who, number> = {
        anonymous: 401, outsider: v === "ELECTORATE" ? 404 : 403, elector: 200, excluded: 403, trustee: 200, manager: 200, observer: 200, systemAdmin: 200,
      };
      for (const who of WHO) {
        const r = await get(published[v].E, who);
        assert.equal(r.status, want[who], `${who}: ${JSON.stringify(r.body)}`);
        if (r.status === 200) {
          assert.equal(r.body.visibility, v);
          assert.equal(r.body.boxUrl, "https://box.example.test");
        } else assert.ok(!("boxUrl" in r.body) && !("title" in r.body));
      }
    });

    it(`${v}: 권한이 필요한 경로와 본인용 경로도 바깥 사람에게 선거가 있는지 알려 주지 않는다`, async () => {
      const E = published[v].E;
      const hidden = v === "ELECTORATE";
      const cases: [string, string, unknown, number][] = [
        ["GET", `${E}/admin`, undefined, 403],
        ["PATCH", E, { title: "x" }, 403],
        ["PUT", `${E}/visibility`, { visibility: "PUBLIC" }, 403],
        ["POST", `${E}/publish`, undefined, 403],
        ["GET", `${E}/participants`, undefined, 403],
        ["GET", `${E}/electorate`, undefined, 403],
        ["GET", `${E}/eligibility-requests/me`, undefined, 200],
        ["GET", `${E}/open-ballot/me`, undefined, 200],
        ["POST", `${E}/open-ballot`, { choices: [0] }, 403],
        ["POST", `${E}/token`, { blinded: "00" }, 403],
        ["GET", `${E}/keygen`, undefined, 403],
        ["POST", `${E}/tally/release`, undefined, 403],
      ];
      for (const [method, path, body, open] of cases) {
        const r = await ctx.call(method, path, { token: tokens.outsider, body });
        assert.equal(r.status, hidden ? 404 : open, `${method} ${path}: ${JSON.stringify(r.body)}`);
        if (hidden) assert.deepEqual(r.body, { code: "NOT_FOUND", message: "선거를 찾을 수 없습니다." });
        // 로그인하지 않았으면 어느 선거든, 없는 선거든 401 이다
        assert.equal((await ctx.call(method, path, { body })).status, 401, `${method} ${path} (anonymous)`);
      }
      // 명부에 없는 사람의 이의신청: 선거인에게만 공개한 선거는 받지 않는다
      const filed = await ctx.call("POST", `${E}/eligibility-requests`, { token: tokens.outsider, body: { reason: "명부에 없어요" } });
      assert.equal(filed.status, hidden ? 404 : 409, JSON.stringify(filed.body));
    });
  }

  it("ELECTORATE: 볼 수 없는 선거의 답은 없는 선거의 답과 글자까지 같다", async () => {
    const E = published.ELECTORATE.E;
    for (const route of ["", ...PUBLIC_ROUTES, "/participants/summary", "/admin", "/eligibility-requests/me", "/keygen"]) {
      for (const who of ["anonymous", "outsider"] as Who[]) {
        const [hidden, missing] = [await get(E + route, who), await get(MISSING + route, who)];
        assert.equal(hidden.status, missing.status, `${who} ${route}`);
        assert.deepEqual(hidden.body, missing.body, `${who} ${route}`);
      }
    }
  });

  it("ELECTORATE: 선거를 쿼리나 본문으로 가리키는 경로(감사 로그, 권한)도 없는 선거와 같은 답을 한다", async () => {
    const outsider = tokens.outsider;
    const someone = await ctx.login(sid(702), "아무개");
    const id = (x: string) => x.replace("/elections/", "");
    const calls = (e: string) => [
      ctx.call("GET", `/audit?electionId=${id(e)}`, { token: outsider }),
      ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${id(e)}`, { token: outsider }),
      ctx.call("POST", "/grants", { token: outsider, body: { userId: someone.id, role: "OBSERVER", resourceType: "ELECTION", resourceId: id(e) } }),
    ];
    const [hidden, missing] = [await Promise.all(calls(published.ELECTORATE.E)), await Promise.all(calls(MISSING))];
    hidden.forEach((r, i) => {
      assert.equal(r.status, 404, String(i));
      assert.deepEqual(r.body, missing[i].body, String(i));
    });
    // 볼 수 있는 선거에서는 전처럼 권한이 없다고 답한다
    for (const v of ["PUBLIC", "MEMBERS"] as const) for (const r of await Promise.all(calls(published[v].E))) assert.equal(r.status, 403, v);
    // 그 선거의 참관인·관리자는 전처럼 본다
    assert.equal((await ctx.call("GET", `/audit?electionId=${published.ELECTORATE.id}`, { token: tokens.observer })).status, 200);
    assert.equal((await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${published.ELECTORATE.id}`, { token: tokens.manager })).status, 200);
    assert.equal((await ctx.call("GET", `/grants?resourceType=ELECTION&resourceId=${published.ELECTORATE.id}`, { token: tokens.observer })).status, 403);
  });

  it("목록: 공개 범위와 상관없이 선거인·위원·관리자에게만 나온다", async () => {
    const ids = Object.values(published).map((x) => x.id);
    const listed = async (who: Who) => ((await get("/elections", who)).body as { id: string }[]).filter((x) => ids.includes(x.id)).length;
    assert.equal(await listed("outsider"), 0);
    assert.equal(await listed("elector"), 3);
    assert.equal(await listed("manager"), 3);
  });

  it("관리 화면의 설정에 공개 범위가 있고, 따로 정하지 않은 선거는 PUBLIC 이다", async () => {
    for (const v of VIS) assert.equal((await get(`${published[v].E}/admin`, "manager")).body.visibility, v);
    const d = await setupDraft(ctx, org, { count: 3 });
    assert.equal((await get(`/elections/${d.electionId}/admin`, "manager")).body.visibility, "PUBLIC");
    const row = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.equal(row.visibility, "PUBLIC");
  });

  describe("공개 범위 바꾸기", () => {
    const audits = (id: string) => ctx.prisma.auditLog.findMany({ where: { resourceId: id, action: "election.visibility" }, orderBy: { seq: "asc" } });
    const put = (E: string, visibility: string, token = t) => ctx.call("PUT", `${E}/visibility`, { token, body: { visibility } });

    it("초안과 확정한 선거: 선거를 고칠 수 있는 사람이 바꾸고, 바꿀 때마다 감사 기록이 남는다", async () => {
      const d = await setupDraft(ctx, org, { count: 3, trustees: 2 });
      const E = `/elections/${d.electionId}`;
      // 초안: PATCH 로도, 전용 경로로도
      assert.equal((await ctx.call("PATCH", E, { token: t, body: { visibility: "ELECTORATE" } })).status, 200);
      const edit = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.edit" }, orderBy: { seq: "desc" } });
      assert.deepEqual((edit.detail as { visibility: unknown }).visibility, { from: "PUBLIC", to: "ELECTORATE" });
      assert.deepEqual((await put(E, "MEMBERS")).body, { id: d.electionId, visibility: "MEMBERS", changed: true });
      // 같은 값은 바꾸지 않고 기록도 남기지 않는다
      assert.deepEqual((await put(E, "MEMBERS")).body, { id: d.electionId, visibility: "MEMBERS", changed: false });
      assert.equal((await audits(d.electionId)).length, 1);
      assert.equal((await put(E, "FRIENDS")).status, 400);
      assert.equal((await ctx.call("PATCH", E, { token: t, body: { visibility: "FRIENDS" } })).status, 400);

      await freeze(ctx, org, d);
      // 확정한 뒤: 설정은 못 바꾸지만 공개 범위는 좁히는 것도 넓히는 것도 된다
      assert.equal((await ctx.call("PATCH", E, { token: t, body: { visibility: "PUBLIC" } })).body.code, "ELECTION_NOT_DRAFT");
      assert.equal((await put(E, "ELECTORATE")).status, 200);
      assert.equal((await ctx.call("GET", `${E}/closing`, {})).status, 404);
      assert.equal((await put(E, "PUBLIC")).status, 200);
      assert.equal((await ctx.call("GET", `${E}/closing`, {})).status, 200);
      const log = await audits(d.electionId);
      assert.deepEqual(log.map((a) => [(a.detail as { from: string }).from, (a.detail as { to: string }).to]), [["ELECTORATE", "MEMBERS"], ["MEMBERS", "ELECTORATE"], ["ELECTORATE", "PUBLIC"]]);
      assert.equal(log[2].actorId, org.orgAdmin.id);

      // 참관인과 바깥 사람은 바꾸지 못한다
      const observer = await ctx.login(sid(702), "참관");
      await ctx.call("POST", "/grants", { token: t, body: { userId: observer.id, role: "OBSERVER", resourceType: "ELECTION", resourceId: d.electionId } });
      assert.equal((await put(E, "ELECTORATE", observer.token)).status, 403);
      assert.equal((await put(E, "ELECTORATE", tokens.outsider)).status, 403);
      assert.equal((await ctx.call("PUT", `${E}/visibility`, { body: { visibility: "ELECTORATE" } })).status, 401);
      assert.equal((await get(`${E}/admin`, "manager")).body.visibility, "PUBLIC");
    });

    it("결과를 공표했거나 끝난 선거: 넓히는 것만 된다", async () => {
      for (const set of [published, openMode]) {
        const m = set.MEMBERS;
        const narrow = await put(m.E, "ELECTORATE");
        assert.equal(narrow.status, 409);
        assert.equal(narrow.body.code, "VISIBILITY_NARROW_AFTER_END");
        assert.equal((await audits(m.id)).length, 0);
        assert.equal((await ctx.call("GET", `${m.E}/result`, {})).status, 401);
        assert.deepEqual((await put(m.E, "PUBLIC")).body, { id: m.id, visibility: "PUBLIC", changed: true });
        assert.equal((await ctx.call("GET", `${m.E}/result`, {})).status, 200);
        assert.equal((await put(m.E, "MEMBERS")).body.code, "VISIBILITY_NARROW_AFTER_END");
      }
      // 선거인에게만 공개한 선거도 공표한 뒤에 넓힐 수 있다
      const e = published.ELECTORATE;
      assert.equal((await put(e.E, "MEMBERS")).status, 200);
      assert.equal((await get(`${e.E}/result`, "outsider")).status, 200);
      assert.equal((await ctx.call("GET", `${e.E}/result`, {})).status, 401);
    });
  });
});
