import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ElectionJson } from "gpyo-crypto";
import { type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("발급 순서: 마감하면 DB 에 남지 않는다", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  /** 선거인 행과, PostgreSQL 이 행마다 가진 값(고친 트랜잭션 번호) */
  const rows = () => ctx.prisma.$queryRaw<{ id: string; studentId: string; userId: string | null; issued: Date | null; xmin: string }[]>`
    SELECT "id", "studentId", "userId", "tokenIssuedAt" AS issued, xmin::text AS xmin FROM "ElectorateEntry" WHERE "electionId" = ${d.electionId} ORDER BY "studentId"`;

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, { count: 5, opensInMs: -HOUR, durationMs: 10 * HOUR });
    election = await freeze(ctx, org, d);
  });
  after(() => ctx.close());

  it("마감 공고를 적을 때 선거인 행을 학번순으로 한 번에 다시 쓴다: 값은 그대로, 고친 순서는 사라진다", async () => {
    for (const n of [4, 1, 3]) {
      const got = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
      assert.equal(got.res.status, 200);
      ctx.box.cast(d.electionId, got.token, got.signature!, [0, 0]);
    }
    const open = await rows();
    const order = (list: typeof open) => list.filter((r) => r.issued).sort((a, b) => Number(a.xmin) - Number(b.xmin)).map((r) => r.studentId);
    assert.deepEqual(order(open), [sid(4), sid(1), sid(3)], "투표 중에는 행을 고친 순서가 곧 발급 순서다");

    ctx.clock.advance(11 * HOUR);
    const closing = await ctx.call("GET", `/elections/${d.electionId}/closing`);
    assert.equal(closing.body.closing.entries, 3);
    const closed = await rows();
    assert.equal(new Set(closed.map((r) => r.xmin)).size, 1, "모든 행이 한 트랜잭션에서 다시 쓰였다");
    const strip = (list: typeof open) => list.map(({ xmin: _xmin, ...rest }) => rest);
    assert.deepEqual(strip(closed), strip(open), "id, 계정, 발급 여부는 그대로다");
    // 한 번 적은 뒤에는 다시 쓰지 않는다
    await ctx.call("GET", `/elections/${d.electionId}/closing`);
    assert.deepEqual((await rows()).map((r) => r.xmin), closed.map((r) => r.xmin));
  });
});
