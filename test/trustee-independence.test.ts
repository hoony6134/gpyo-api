import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { trusteeKeygen } from "gpyo-crypto";
import { canonicalJson } from "../src/common/canonical.js";
import { type Ctx, member, type Org, runKeygen, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("개표 위원: 수의 아래 한도와 직무 분리", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  /** 초안을 만들고 주어진 사람들을 위원으로 지정해 각자 키를 낸다. 확정 응답을 돌려준다. */
  const freezeWith = async (people: { token: string; id: string }[], o: Record<string, unknown> = {}) => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 0, ...o });
    const E = `/elections/${d.electionId}`;
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: t, body: { userIds: people.map((p) => p.id) } })).status, 200);
    const keys: string[] = [];
    for (const [i, p] of people.entries()) {
      const k = trusteeKeygen(d.electionId, i);
      keys.push(k.pub.h);
      assert.equal((await ctx.call("POST", `${E}/trustees/me/key`, { token: p.token, body: k.pub })).status, 200);
    }
    return { d, E, keys, res: await ctx.call("POST", `${E}/freeze`, { token: t }) };
  };

  it("전원 방식에서 위원이 한 명이면 확정할 수 없다", async () => {
    const { res } = await freezeWith([await ctx.login(sid(900), "위원0")]);
    assert.equal(res.status, 422);
    assert.equal(res.body.code, "TOO_FEW_TRUSTEES");
  });

  it("위원이 모두 선거 관리 권한을 가진 사람이면 확정할 수 없다", async () => {
    const other = await member(ctx, org, 801, "ELECTION_ADMIN");
    const { res } = await freezeWith([org.orgAdmin, other]);
    assert.equal(res.status, 422);
    assert.equal(res.body.code, "TRUSTEES_NOT_INDEPENDENT");
  });

  it("관리 권한이 없는 위원이 한 명이라도 있으면 확정되고, 누가 표를 열 수 있는지 유권자에게 보인다", async () => {
    const outsider = await ctx.login(sid(901), "위원1");
    const { d, E, keys, res } = await freezeWith([org.orgAdmin, outsider], { opensInMs: -3_600_000 });
    assert.equal(res.status, 200, JSON.stringify(res.body));

    const voter = await ctx.login(sid(1));
    const detail = await ctx.call("GET", E, { token: voter.token });
    assert.deepEqual(detail.body.trustees, [
      { index: 0, name: "조직관리자", keyFingerprint: sha("gpyo/trustee-key|" + keys[0]) },
      { index: 1, name: "위원1", keyFingerprint: sha("gpyo/trustee-key|" + keys[1]) },
    ]);
    const election = ctx.box.registered.get(d.electionId)!.election;
    assert.equal(detail.body.electionFingerprint, sha("gpyo/election|" + canonicalJson(election)));

    // 로그인 없이 보는 공고에는 이름이 없다
    const pub = await ctx.call("GET", `${E}/closing`);
    assert.deepEqual(pub.body.trustees, detail.body.trustees.map((x: { index: number; keyFingerprint: string }) => ({ index: x.index, keyFingerprint: x.keyFingerprint })));
    assert.equal(pub.body.electionFingerprint, detail.body.electionFingerprint);
  });

  it("문턱 방식: 관리 권한을 가진 위원이 t 명 이상이면 확정할 수 없다", async () => {
    const other = await member(ctx, org, 802, "ELECTION_ADMIN");
    const d = await setupDraft(ctx, org, { count: 3, trustees: 0, threshold: 2 });
    const E = `/elections/${d.electionId}`;
    const outsider = await ctx.login(sid(902), "위원2");
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: t, body: { userIds: [org.orgAdmin.id, other.id, outsider.id] } })).status, 200);
    d.trustees = [org.orgAdmin, other, outsider];
    await runKeygen(ctx, d);
    const res = await ctx.call("POST", `${E}/freeze`, { token: t });
    assert.equal(res.status, 422);
    assert.equal(res.body.code, "TRUSTEES_NOT_INDEPENDENT");
  });
});
