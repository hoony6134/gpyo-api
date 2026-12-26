import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { AuditService } from "../src/audit/audit.service.js";
import { type Ctx, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("감사 로그의 잠금: 트랜잭션 끝에서만 잡는다", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  const verify = async () => (await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body;

  it("트랜잭션 안에서 쓴 줄은 커밋 직전에 순서대로 붙고, 취소되면 남지 않는다", async () => {
    const audit = ctx.app.get(AuditService);
    const count = await ctx.prisma.auditLog.count();
    await ctx.prisma.$transaction(async (tx) => {
      await audit.append({ action: "test.one", resourceType: "SYSTEM" }, tx);
      await audit.append({ action: "test.two", resourceType: "SYSTEM", detail: { n: 2 } }, tx);
      // 아직 쓰지 않았고 전역 잠금도 잡지 않았다: 그사이 다른 기록이 기다리지 않고 먼저 붙는다
      assert.equal(await tx.auditLog.count(), count);
      await audit.append({ action: "test.other", resourceType: "SYSTEM" });
    });
    const rows = await ctx.prisma.auditLog.findMany({ orderBy: { seq: "desc" }, take: 3 });
    assert.deepEqual(rows.reverse().map((r) => r.action), ["test.other", "test.one", "test.two"]);
    assert.deepEqual(rows[2].detail, { n: 2 });

    await assert.rejects(ctx.prisma.$transaction(async (tx) => {
      await audit.append({ action: "test.cancelled", resourceType: "SYSTEM" }, tx);
      throw new Error("취소");
    }), /취소/);
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "test.cancelled" } }), 0);
    assert.deepEqual([(await verify()).ok, (await verify()).count], [true, count + 3]);
  });

  it("한 선거를 끝내며 투표함을 기다리는 동안에도 다른 선거의 투표권 발급은 멈추지 않는다", async () => {
    const voting = await setupDraft(ctx, org, { count: 4, trustees: 2 });
    const election = await freeze(ctx, org, voting);
    const ending = await setupDraft(ctx, org, { count: 2, trustees: 2 });
    await freeze(ctx, org, ending);
    // 끝낼 선거에 기다리는 이의신청이 하나 있다: 끝낼 때 닫으면서 감사 기록을 쓰고, 그 뒤에 투표함을 부른다
    const applicant = await ctx.login(sid(650), "신청자");
    assert.equal((await ctx.call("POST", `/elections/${ending.electionId}/eligibility-requests`, { token: applicant.token, body: { reason: "명부에 없어요" } })).status, 201);
    ctx.clock.advance(HOUR + 5000);

    // 투표함이 느리게 답한다
    let sealing = false;
    const seal = ctx.box.seal.bind(ctx.box);
    ctx.box.seal = async (id: string) => {
      sealing = true;
      await new Promise((ok) => setTimeout(ok, 1500));
      sealing = false;
      return seal(id);
    };
    try {
      const cancel = ctx.call("POST", `/elections/${ending.electionId}/cancel`, { token: org.orgAdmin.token, body: { reason: "취소" } });
      while (!sealing) await new Promise((ok) => setTimeout(ok, 20));
      const voter = await ctx.login(sid(1));
      const issued = await obtainToken(ctx, election, voter.token);
      assert.equal(issued.res.status, 200, JSON.stringify(issued.res.body));
      assert.equal(sealing, true, "투표함 호출이 끝나기 전에 발급되었다");
      assert.equal((await cancel).status, 200);
    } finally {
      ctx.box.seal = seal;
    }
    const trail = await ctx.prisma.auditLog.findMany({ where: { resourceId: { in: [voting.electionId, ending.electionId] }, action: { in: ["token.issue", "election.pending.close", "election.cancel"] } }, orderBy: { seq: "asc" } });
    assert.deepEqual(trail.map((x) => x.action), ["token.issue", "election.pending.close", "election.cancel"]);
    assert.equal((await verify()).ok, true);
  });
});
