import assert from "node:assert/strict";
import type { webcrypto } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { ADMIN_ID, type Ctx, sid, startApp, WEB_ORIGIN } from "./helpers.js";

describe("개발용 로그인과 세션", () => {
  let ctx: Ctx;
  before(async () => { ctx = await startApp(); });
  after(() => ctx.close());

  it("dev-login → 세션 JWT → /me", async () => {
    const r = await ctx.call("POST", "/auth/dev-login", { body: { studentId: sid(1), name: "김지스트", email: "Gist@GM.gist.ac.kr" } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.studentId, sid(1));
    assert.equal(r.body.user.email, "gist@gm.gist.ac.kr");
    const me = await ctx.call("GET", "/me", { token: r.body.token });
    assert.equal(me.status, 200);
    assert.equal(me.body.user.name, "김지스트");
    assert.deepEqual(me.body.grants, []);
  });

  it("세션이 없거나 틀리면 401 이고 오류 본문은 { code, message }", async () => {
    const none = await ctx.call("GET", "/me");
    assert.equal(none.status, 401);
    assert.deepEqual(Object.keys(none.body).sort(), ["code", "message"]);
    assert.equal(none.body.code, "UNAUTHORIZED");
    const bad = await ctx.call("GET", "/me", { token: "not-a-jwt" });
    assert.equal(bad.status, 401);
  });

  it("학부생 학번 형식이 아니면 로그인할 수 없다", async () => {
    for (const studentId of ["20251001", "2025500", "202550011", "19995001"]) {
      const r = await ctx.call("POST", "/auth/dev-login", { body: { studentId, name: "김지스트", email: "a@gist.ac.kr" } });
      assert.equal(r.status, 403, studentId);
      assert.equal(r.body.code, "NOT_UNDERGRAD");
    }
  });

  it("입력이 틀리면 400 VALIDATION_FAILED", async () => {
    const r = await ctx.call("POST", "/auth/dev-login", { body: { studentId: sid(1), name: "김지스트", email: "a@gist.ac.kr", extra: 1 } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "VALIDATION_FAILED");
  });

  it("SYSTEM_ADMIN_SUBS 의 계정은 첫 로그인에 시스템 관리자가 되고, 다시 로그인해도 한 번만 받는다", async () => {
    const a = await ctx.login(ADMIN_ID);
    await ctx.login(ADMIN_ID);
    const me = await ctx.call("GET", "/me", { token: a.token });
    assert.equal(me.body.grants.length, 1);
    assert.equal(me.body.grants[0].role, "SYSTEM_ADMIN");
    assert.equal(me.body.grants[0].resourceType, "SYSTEM");
  });

  it("CORS 는 WEB_ORIGIN 만 허용한다", async () => {
    const ok = await ctx.call("GET", "/me", { headers: { origin: WEB_ORIGIN } });
    assert.equal(ok.headers.get("access-control-allow-origin"), WEB_ORIGIN);
    assert.equal(ok.headers.get("access-control-allow-credentials"), null);
    const other = await ctx.call("GET", "/me", { headers: { origin: "https://evil.example" } });
    assert.equal(other.headers.get("access-control-allow-origin"), null);
  });

  it("OpenAPI 문서를 /v1/docs-json 으로 준다", async () => {
    const r = await ctx.call("GET", "/docs-json");
    assert.equal(r.status, 200);
    assert.ok(r.body.paths["/v1/elections/{id}/token"].post);
    assert.ok(r.body.paths["/v1/elections/{id}/turnout"].get);
    assert.ok(r.body.components.schemas.TurnoutResponse.properties.pct);
  });
});

describe("OIDC ID 토큰 검증 (로컬 JWKS)", () => {
  let ctx: Ctx;
  let jwks: Server;
  let issuer: string;
  const audience = "gpyo-web-client";
  let sign: (
    claims: Record<string, unknown>,
    o?: { key?: webcrypto.CryptoKey; aud?: string | string[]; iss?: string; exp?: string | null; iat?: number | null },
  ) => Promise<string>;
  let otherKey: webcrypto.CryptoKey;

  before(async () => {
    const kp = await generateKeyPair("RS256");
    otherKey = (await generateKeyPair("RS256")).privateKey;
    const jwk = { ...(await exportJWK(kp.publicKey)), kid: "k1", alg: "RS256", use: "sig" };
    jwks = createServer((req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((r) => jwks.listen(0, "127.0.0.1", r));
    issuer = `http://127.0.0.1:${(jwks.address() as AddressInfo).port}`;
    sign = (claims, o = {}) => {
      const jwt = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "k1" }).setIssuer(o.iss ?? issuer).setAudience(o.aud ?? audience);
      if (o.iat !== null) jwt.setIssuedAt(o.iat);
      if (o.exp !== null) jwt.setExpirationTime(o.exp ?? "5m");
      return jwt.sign(o.key ?? kp.privateKey);
    };
    ctx = await startApp({
      env: {
        AUTH_MODE: "oidc", OIDC_ISSUER: issuer, OIDC_AUDIENCE: audience, OIDC_JWKS_URL: `${issuer}/jwks`,
        OIDC_STUDENT_ID_CLAIM: "sid", SYSTEM_ADMIN_SUBS: "admin-sub",
      },
    });
  });
  after(async () => {
    await ctx.close();
    jwks.close();
  });

  const good = { sub: "user-1", name: "김지스트", email: "gist@gm.gist.ac.kr", sid: sid(7), is_student_id_verified: true };

  it("올바른 토큰이면 세션을 준다 (학번 클레임 이름은 설정값)", async () => {
    const r = await ctx.call("POST", "/auth/session", { body: { idToken: await sign(good) } });
    assert.equal(r.status, 200);
    assert.equal(r.body.user.studentId, sid(7));
    const me = await ctx.call("GET", "/me", { token: r.body.token });
    assert.equal(me.status, 200);
    const u = await ctx.prisma.user.findUniqueOrThrow({ where: { sub: "user-1" } });
    assert.equal(u.studentIdVerified, true);
  });

  it("서명 키·발급자·대상·만료가 틀리면 401", async () => {
    const cases = [
      await sign(good, { key: otherKey }),
      await sign(good, { iss: "https://other.example" }),
      await sign(good, { aud: "someone-else" }),
      await sign(good, { exp: "-1m" }),
      "garbage",
    ];
    for (const idToken of cases) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken } });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "INVALID_ID_TOKEN");
    }
  });

  it("만료·발급 시각이 없거나 발급된 지 오래된 토큰은 받지 않는다", async () => {
    const now = Math.floor(Date.now() / 1000);
    const cases = [
      await sign({ ...good, sub: "age-1" }, { exp: null }),
      await sign({ ...good, sub: "age-2" }, { iat: null }),
      await sign({ ...good, sub: "age-3" }, { iat: now - 601, exp: "1h" }),
      await sign({ ...good, sub: "age-4" }, { iat: now - 30 * 86400, exp: "1h" }),
    ];
    for (const idToken of cases) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken } });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "INVALID_ID_TOKEN");
    }
    assert.equal(await ctx.prisma.user.count({ where: { sub: { startsWith: "age-" } } }), 0);
    const fresh = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "age-ok", sid: sid(70) }, { iat: now - 300, exp: "1h" }) } });
    assert.equal(fresh.status, 200);
  });

  it("대상이 여럿이면 azp 가 우리 클라이언트여야 하고, azp 가 있으면 우리 클라이언트여야 한다", async () => {
    const both = [audience, "another-client"];
    const bad = [
      await sign({ ...good, sub: "azp-1" }, { aud: both }),
      await sign({ ...good, sub: "azp-2", azp: "another-client" }, { aud: both }),
      await sign({ ...good, sub: "azp-3", azp: "another-client" }),
    ];
    for (const idToken of bad) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken } });
      assert.equal(r.status, 401);
      assert.equal(r.body.code, "INVALID_ID_TOKEN");
    }
    const ok = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "azp-ok", sid: sid(71), azp: audience }, { aud: both }) } });
    assert.equal(ok.status, 200);
  });

  it("alg=none 과 HS256 토큰은 받지 않는다", async () => {
    const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const payload = { ...good, iss: issuer, aud: audience, exp: Math.floor(Date.now() / 1000) + 300 };
    const none = `${b64({ alg: "none" })}.${b64(payload)}.`;
    const hs = await new SignJWT(payload).setProtectedHeader({ alg: "HS256" }).sign(new TextEncoder().encode("x".repeat(32)));
    for (const idToken of [none, hs]) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken } });
      assert.equal(r.status, 401);
    }
  });

  it("학번이 인증되지 않았거나 학부생이 아니면 403", async () => {
    for (const claims of [
      { ...good, sub: "u2", is_student_id_verified: false },
      { ...good, sub: "u3", sid: "20241001" },
      { sub: "u4", name: "교직원", email: "staff@gist.ac.kr" },
    ]) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken: await sign(claims) } });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "NOT_UNDERGRAD");
    }
    assert.equal(await ctx.prisma.user.count({ where: { sub: { in: ["u2", "u3", "u4"] } } }), 0);
  });

  it("계정에 묶인 학번은 바뀌지 않고, 한 학번은 한 계정에만 묶인다", async () => {
    const denied = () => ctx.prisma.auditLog.findMany({ where: { action: "auth.login.denied" }, orderBy: { seq: "asc" } });
    const before = (await denied()).length;
    const first = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "pin-1", sid: sid(21) }) } });
    assert.equal(first.status, 200);
    // 성공한 로그인은 감사 로그에 적지 않고(발급 기록과 시각으로 이어 붙일 수 없도록), 가입·로그인 시각은 날짜(한국 시각 0시)까지만 남긴다
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "auth.login" } }), 0);
    const saved = await ctx.prisma.user.findUniqueOrThrow({ where: { sub: "pin-1" } });
    for (const at of [saved.createdAt, saved.lastLoginAt!]) {
      assert.equal((at.getTime() + 9 * 3_600_000) % 86_400_000, 0);
      assert.ok(at <= ctx.clock.now() && ctx.clock.now().getTime() - at.getTime() < 86_400_000);
    }

    // 같은 계정이 다른 학번으로 오면 받지 않고, 저장된 학번도 그대로다
    const changed = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "pin-1", sid: sid(22) }) } });
    assert.equal(changed.status, 403);
    assert.equal(changed.body.code, "STUDENT_ID_CHANGED");
    const u = await ctx.prisma.user.findUniqueOrThrow({ where: { sub: "pin-1" } });
    assert.equal(u.studentId, sid(21));
    assert.equal(u.boundStudentId, sid(21));

    // 다른 계정이 이미 묶인 학번으로 오면 받지 않고, 계정도 만들어지지 않는다
    const taken = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "pin-2", sid: sid(21) }) } });
    assert.equal(taken.status, 403);
    assert.equal(taken.body.code, "STUDENT_ID_TAKEN");
    assert.equal(await ctx.prisma.user.count({ where: { sub: "pin-2" } }), 0);

    assert.deepEqual((await denied()).slice(before).map((x) => x.detail), [
      { reason: "STUDENT_ID_CHANGED", userId: u.id },
      { reason: "STUDENT_ID_TAKEN", userId: u.id },
    ]);
    // 같은 학번으로 다시 로그인하는 것은 된다
    assert.equal((await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "pin-1", sid: sid(21) }) } })).status, 200);
  });

  it("시스템 관리자가 묶음을 풀면 그 학번은 다른 계정에 묶일 수 있다", async () => {
    const admin = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "admin-sub", sid: sid(30) }) } });
    const old = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "old-account", sid: sid(31) }) } });
    assert.equal(old.status, 200);
    const reset = (token: string) => ctx.call("POST", `/users/${old.body.user.id}/student-id/reset`, { token });
    assert.equal((await reset(old.body.token)).status, 403, "시스템 관리자만");
    assert.equal((await reset(admin.body.token)).status, 204);
    assert.equal((await ctx.call("POST", "/users/none/student-id/reset", { token: admin.body.token })).status, 404);

    // 풀린 계정의 세션은 학번이 인증되지 않은 계정이 된다
    assert.equal((await ctx.call("GET", "/me", { token: old.body.token })).body.user.studentId, null);
    const fresh = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "new-account", sid: sid(31) }) } });
    assert.equal(fresh.status, 200);
    assert.equal((await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "old-account", sid: sid(31) }) } })).body.code, "STUDENT_ID_TAKEN");
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "user.studentid.reset" } });
    assert.equal(log.actorId, admin.body.user.id);
    assert.deepEqual(log.detail, { userId: old.body.user.id, wasBound: true });
  });

  it("이메일 클레임은 학생 메일 도메인의 엄격한 주소여야 한다", async () => {
    const bad = [
      "gist@gist.ac.kr", "gist@gm.gist.ac.kr.evil.example", "gist@evil.example", "\"a b\"@gm.gist.ac.kr", "\"x@evil.example\"@gm.gist.ac.kr",
      " gist@gm.gist.ac.kr", "gist@gm.gist.ac.kr ", "a..b@gm.gist.ac.kr", ".a@gm.gist.ac.kr", "a@b@gm.gist.ac.kr", "gist@gm.gist.ac.kr\n", "", 7, null,
    ];
    for (const [i, email] of bad.entries()) {
      const r = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: `mail-${i}`, sid: sid(40 + i), email }) } });
      assert.equal(r.status, 403, String(email));
      assert.equal(r.body.code, "EMAIL_NOT_ALLOWED", String(email));
    }
    assert.equal(await ctx.prisma.user.count({ where: { sub: { startsWith: "mail-" } } }), 0);
    const ok = await ctx.call("POST", "/auth/session", { body: { idToken: await sign({ ...good, sub: "mail-ok", sid: sid(60), email: "Gil-Dong.Hong_1@GM.GIST.AC.KR" }) } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.user.email, "gil-dong.hong_1@gm.gist.ac.kr");
  });

  it("AUTH_MODE=oidc 에서는 dev-login 이 404", async () => {
    const r = await ctx.call("POST", "/auth/dev-login", { body: { studentId: sid(1), name: "김지스트", email: "a@gist.ac.kr" } });
    assert.equal(r.status, 404);
    assert.equal(r.body.code, "NOT_FOUND");
  });
});
