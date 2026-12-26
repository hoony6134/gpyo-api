import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AUDIT_GENESIS, auditHash } from "../src/audit/audit.service.js";
import { type Ctx, freeze, type Org, setupDraft, setupOrg, startApp } from "./helpers.js";

describe("감사 로그의 고정점", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    await freeze(ctx, org, await setupDraft(ctx, org, { count: 3, trustees: 2 }));
  });
  after(() => ctx.close());

  it("감사 로그: 밖에 적어 둔 고정점과 견주면, 해시를 전부 다시 계산해 넣은 것과 꼬리를 자른 것도 드러난다", async () => {
    const admin = org.admin.token;
    const verify = async (a?: { count: number; headHash: string }) =>
      (await ctx.call("GET", "/audit/verify" + (a ? `?anchorCount=${a.count}&anchorHash=${a.headHash}` : ""), { token: admin })).body;
    const before = await verify();
    assert.equal(before.ok, true);
    assert.equal(before.anchor, null);
    // 시험은 표의 소유자로 접속한다: 서비스가 이런 역할로 돌면 트리거는 보호가 되지 못한다고 알려 준다
    assert.equal(before.dbRoleCanRewrite, true);
    const anchor = { count: before.count, headHash: before.headHash };
    assert.equal((await verify(anchor)).anchor, "MATCH");
    // 뒤에 줄이 더 붙어도 고정점은 그대로 맞는다
    assert.equal((await ctx.call("GET", "/audit", { token: org.orgAdmin.token })).status, 403); // 거부 기록 한 줄
    const later = await verify(anchor);
    assert.equal(later.count, anchor.count + 1);
    assert.equal(later.anchor, "MATCH");
    assert.equal((await ctx.call("GET", "/audit/verify?anchorCount=1", { token: admin })).status, 400);
    assert.equal((await ctx.call("GET", `/audit/verify?anchorCount=x&anchorHash=${anchor.headHash}`, { token: admin })).status, 400);

    // DB 관리자가 보호 장치를 끄고, 한 줄을 고친 뒤 그 뒤의 해시를 전부 다시 계산해 넣었다고 하자
    const rows = await ctx.prisma.auditLog.findMany({ orderBy: { seq: "asc" } });
    const target = rows.find((r) => r.action === "election.freeze")!;
    const restore = async (to: typeof rows) => {
      for (const r of to) await ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "actorId" = ${r.actorId}, "prevHash" = ${r.prevHash}, "hash" = ${r.hash} WHERE "seq" = ${r.seq}`;
    };
    await ctx.prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER USER`);
    try {
      let prev = AUDIT_GENESIS;
      // 고유 제약(hash)에 걸리지 않도록 뒤에서부터 임시 값으로 비켜 둔다
      await ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "hash" = 'tmp-' || "seq"::text WHERE "seq" >= ${target.seq}`;
      const forged = rows.map((r) => {
        const row = { ...r, prevHash: prev, actorId: r.seq === target.seq ? org.admin.id : r.actorId };
        row.hash = auditHash(row);
        prev = row.hash;
        return row;
      });
      await restore(forged.filter((r) => r.seq >= target.seq));
      const forgedVerify = await verify(anchor);
      assert.equal(forgedVerify.ok, true); // 체인만 보면 멀쩡하다
      assert.equal(forgedVerify.anchor, "MISMATCH"); // 고정점과는 어긋난다

      // 원래대로 돌려놓고, 이번에는 꼬리를 자른다
      await ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "hash" = 'tmp-' || "seq"::text WHERE "seq" >= ${target.seq}`;
      await restore(rows.filter((r) => r.seq >= target.seq));
      assert.equal((await verify(anchor)).anchor, "MATCH");
      const tail = rows.slice(-2);
      await ctx.prisma.$executeRaw`DELETE FROM "AuditLog" WHERE "seq" >= ${tail[0].seq}`;
      const cut = await verify(anchor);
      assert.equal(cut.ok, true);
      assert.equal(cut.anchor, "SHORTER");
      await ctx.prisma.auditLog.createMany({ data: tail.map((r) => ({ ...r, detail: r.detail ?? undefined })) });
      assert.equal((await verify(anchor)).anchor, "MATCH");
    } finally {
      await ctx.prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" ENABLE TRIGGER USER`);
    }
  });
});
