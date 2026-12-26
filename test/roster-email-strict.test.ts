import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { type Ctx, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
// 로그인한 계정의 메일은 s<학번>@gm.gist.ac.kr 이다(helpers 의 login)
const members = [
  { studentId: sid(1), name: "메일이 같은 사람", email: `S${sid(1)}@gm.gist.ac.kr` },
  { studentId: sid(2), name: "메일이 다른 사람", email: "someone-else@gm.gist.ac.kr" },
  { studentId: sid(3), name: "메일이 없는 사람" },
];

for (const mode of ["match", "require"] as const) {
  describe(`명부의 메일과 계정의 메일 견주기 (ROSTER_EMAIL_STRICT=${mode})`, () => {
    let ctx: Ctx;
    let org: Org;
    before(async () => {
      ctx = await startApp({ env: { ROSTER_EMAIL_STRICT: mode } });
      org = await setupOrg(ctx);
    });
    after(() => ctx.close());
    const reasons = async (electionId: string, action: string) =>
      (await ctx.prisma.auditLog.findMany({ where: { resourceId: electionId, action }, orderBy: { seq: "asc" } })).map((x) => (x.detail as { reason: string }).reason);

    it("비밀투표: 학번이 명부에 있어도 메일이 다르면 투표권을 받지 못한다", async () => {
      const d = await setupDraft(ctx, org, { members, trustees: 2, opensInMs: -HOUR });
      const election = await freeze(ctx, org, d);
      const [same, other, none] = [await ctx.login(sid(1)), await ctx.login(sid(2)), await ctx.login(sid(3))];
      assert.equal((await obtainToken(ctx, election, same.token)).res.status, 200);
      const refused = await obtainToken(ctx, election, other.token);
      assert.deepEqual([refused.res.status, refused.res.body.code], [403, "NOT_ELIGIBLE"]);
      assert.match(refused.res.body.message, /메일 주소/);
      const third = await obtainToken(ctx, election, none.token);
      assert.equal(third.res.status, mode === "match" ? 200 : 403);
      assert.deepEqual(await reasons(d.electionId, "token.issue.denied"), mode === "match" ? ["ROSTER_EMAIL_MISMATCH"] : ["ROSTER_EMAIL_MISMATCH", "ROSTER_EMAIL_MISMATCH"]);
      const issued = await ctx.prisma.electorateEntry.findMany({ where: { electionId: d.electionId, tokenIssuedAt: { not: null } }, select: { studentId: true }, orderBy: { studentId: "asc" } });
      assert.deepEqual(issued.map((x) => x.studentId), mode === "match" ? [sid(1), sid(3)] : [sid(1)]);
    });

    it("기명투표도 같다", async () => {
      const d = await setupDraft(ctx, org, { members, trustees: 2, opensInMs: -HOUR, ballotType: "OPEN", contests: [{ title: "회칙 개정", type: "YES_NO" }] });
      const E = `/elections/${d.electionId}`;
      assert.equal((await ctx.call("POST", `${E}/freeze`, { token: org.orgAdmin.token })).status, 200);
      const cast = async (n: number) => ctx.call("POST", `${E}/open-ballot`, { token: (await ctx.login(sid(n))).token, body: { choices: [0] } });
      assert.equal((await cast(1)).status, 200);
      const refused = await cast(2);
      assert.deepEqual([refused.status, refused.body.code], [403, "NOT_ELIGIBLE"]);
      assert.equal((await cast(3)).status, mode === "match" ? 200 : 403);
      assert.ok((await reasons(d.electionId, "openballot.cast.denied")).every((r) => r === "ROSTER_EMAIL_MISMATCH"));
    });
  });
}

describe("명부의 메일과 계정의 메일 견주기 (기본값: 견주지 않는다)", () => {
  let ctx: Ctx;
  before(async () => {
    ctx = await startApp();
  });
  after(() => ctx.close());

  it("메일이 달라도 학번이 명부에 있으면 받는다", async () => {
    const org = await setupOrg(ctx);
    const d = await setupDraft(ctx, org, { members, trustees: 2, opensInMs: -HOUR });
    const election = await freeze(ctx, org, d);
    for (const n of [1, 2, 3]) assert.equal((await obtainToken(ctx, election, (await ctx.login(sid(n))).token)).res.status, 200, String(n));
  });
});
