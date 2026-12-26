import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ElectionJson } from "gpyo-crypto";
import { AuthService } from "../src/auth/auth.service.js";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("투표권 발급: 한 계정은 한 선거에서 한 번만", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  /** 같은 OIDC sub 로, 인증된 학번만 바꿔 로그인한다 (ID 토큰 검증 뒤에 불리는 AuthService.login 을 그대로 쓴다) */
  const loginAs = (studentId: string) =>
    ctx.app.get(AuthService).login({ sub: "idp:one-account", name: "한계정", email: "one@gm.gist.ac.kr", studentId, studentIdVerified: true });
  const issued = () => ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId, tokenIssuedAt: { not: null } } });

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, { count: 4, opensInMs: -HOUR, durationMs: 10 * HOUR });
    election = await freeze(ctx, org, d);
  });
  after(() => ctx.close());

  it("학번이 바뀐 같은 계정은 다른 선거인의 투표권을 받지 못한다", async () => {
    const first = await loginAs(sid(1));
    assert.equal((await obtainToken(ctx, election, first.token)).res.status, 200);

    // 학번이 바뀐 로그인은 먼저 로그인에서 막힌다. 시스템 관리자가 묶음을 풀어 준 뒤에도 두 번째 투표권은 나가지 않는다.
    await assert.rejects(loginAs(sid(2)), (e: { code?: string }) => e.code === "STUDENT_ID_CHANGED");
    await ctx.app.get(AuthService).resetStudentId(org.admin.id, first.user.id);
    const second = await loginAs(sid(2));
    assert.equal(second.user.id, first.user.id, "같은 sub 는 같은 계정이다");
    const r = await obtainToken(ctx, election, second.token);
    assert.equal(r.res.status, 409);
    assert.equal(r.res.body.code, "ACCOUNT_ALREADY_ISSUED");
    assert.equal(await issued(), 1);
    const entry = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(2) } } });
    assert.equal(entry.tokenIssuedAt, null, "남의 행은 그대로다");
    assert.equal(entry.userId, null);

    // 거절은 누가 시도했는지와 함께 감사 로그에 남는다
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "token.issue.denied", resourceId: d.electionId }, orderBy: { seq: "desc" } });
    assert.equal(log.actorId, first.user.id);
    assert.deepEqual(log.detail, { reason: "ACCOUNT_ALREADY_ISSUED" });

    // 다음 시험을 위해 계정을 원래 학번으로 되돌린다
    await ctx.app.get(AuthService).resetStudentId(org.admin.id, first.user.id);
    await loginAs(sid(1));
  });

  it("진짜 선거인은 자기 투표권을 그대로 받는다", async () => {
    const real = await ctx.login(sid(2));
    assert.equal((await obtainToken(ctx, election, real.token)).res.status, 200);
    assert.equal(await issued(), 2);
  });

  it("같은 학번으로 다시 요청하면 지금처럼 409 TOKEN_ALREADY_ISSUED", async () => {
    const again = await obtainToken(ctx, election, (await loginAs(sid(1))).token);
    assert.equal(again.res.status, 409);
    assert.equal(again.res.body.code, "TOKEN_ALREADY_ISSUED");
  });

  it("DB 도 막는다: 발급된 행에서 (선거, 계정)은 유일하다", async () => {
    const first = await loginAs(sid(1));
    await assert.rejects(
      ctx.prisma.electorateEntry.updateMany({ where: { electionId: d.electionId, studentId: sid(3) }, data: { userId: first.user.id, tokenIssuedAt: new Date() } }),
      (err: { code?: string }) => err.code === "P2002",
    );
  });
});
