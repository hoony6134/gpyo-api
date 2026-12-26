import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { checkToken, type ElectionJson, issuerKey, newToken, token as blindToken, tokenMessage } from "gpyo-crypto";
import { type Ctx, type Draft, freeze, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("투표권 발급: 응답을 받지 못했을 때 같은 가린 값으로 다시 받기", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  const E = () => `/elections/${d.electionId}`;
  /** 브라우저가 제출 전에 보관해 두는 것: 토큰, 가린 값, 가림을 벗기는 값 */
  const prepare = () => {
    const token = newToken();
    const msg = tokenMessage(election.id, token);
    const pk = issuerKey(election);
    const { blinded, inv } = blindToken.blind(pk, msg);
    return { token, msg, pk, inv, blinded: Buffer.from(blinded).toString("hex") };
  };
  const count = (action: string) => ctx.prisma.auditLog.count({ where: { action, resourceId: d.electionId } });
  const issued = () => ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId, tokenIssuedAt: { not: null } } });

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d = await setupDraft(ctx, org, { count: 4, opensInMs: -HOUR, durationMs: 10 * HOUR });
    election = await freeze(ctx, org, d);
  });
  after(() => ctx.close());

  it("같은 가린 값으로 다시 요청하면 같은 서명을 받고, 발급 수는 늘지 않는다", async () => {
    const u = await ctx.login(sid(1));
    const p = prepare();
    const first = await ctx.call("POST", `${E()}/token`, { token: u.token, body: { blinded: p.blinded } });
    assert.equal(first.status, 200);
    // 응답을 받지 못했다고 치고 같은 값으로 다시 요청한다
    const again = await ctx.call("POST", `${E()}/token`, { token: u.token, body: { blinded: p.blinded } });
    assert.equal(again.status, 200);
    assert.equal(again.body.blindSig, first.body.blindSig);
    const sig = blindToken.finalize(p.pk, p.msg, Uint8Array.from(Buffer.from(again.body.blindSig, "hex")), p.inv);
    assert.equal(checkToken(election, p.token, Buffer.from(sig).toString("hex")), true);
    ctx.box.cast(d.electionId, p.token, Buffer.from(sig).toString("hex"), [0, 0]);
    assert.equal(await issued(), 1);
    assert.deepEqual([await count("token.issue"), await count("token.issue.retry")], [1, 1]);

    // 저장한 것은 가린 값의 해시뿐이다
    const dump = await ctx.prisma.$queryRaw<{ t: string }[]>`SELECT string_agg(x::text, '') AS t FROM "ElectorateEntry" x`;
    for (const secret of [p.blinded, first.body.blindSig, p.token]) assert.ok(!dump[0].t.includes(secret));
  });

  it("다른 가린 값으로는 다시 받을 수 없다", async () => {
    const u = await ctx.login(sid(1));
    const other = await ctx.call("POST", `${E()}/token`, { token: u.token, body: { blinded: prepare().blinded } });
    assert.equal(other.status, 409);
    assert.equal(other.body.code, "TOKEN_ALREADY_ISSUED");
    assert.equal(await issued(), 1);
  });

  it("명부에서 제외된 뒤에는 다시 받을 수 없고, 마감하면 해시를 지운다", async () => {
    const u = await ctx.login(sid(2));
    const p = prepare();
    const got = await ctx.call("POST", `${E()}/token`, { token: u.token, body: { blinded: p.blinded } });
    assert.equal(got.status, 200);
    const sig = blindToken.finalize(p.pk, p.msg, Uint8Array.from(Buffer.from(got.body.blindSig, "hex")), p.inv);
    ctx.box.cast(d.electionId, p.token, Buffer.from(sig).toString("hex"), [1, 1]);
    const where = { electionId_studentId: { electionId: d.electionId, studentId: sid(2) } };
    await ctx.prisma.electorateEntry.update({ where, data: { ineligibleAt: new Date(), ineligibleReason: "시험" } });
    assert.equal((await ctx.call("POST", `${E()}/token`, { token: u.token, body: { blinded: p.blinded } })).status, 403);
    await ctx.prisma.electorateEntry.update({ where, data: { ineligibleAt: null, ineligibleReason: null } });

    ctx.clock.advance(11 * HOUR);
    assert.equal((await ctx.call("GET", `${E()}/closing`)).body.closing.entries, 2);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId, blindedHash: { not: null } } }), 0);
    assert.equal(await issued(), 2);
  });
});
