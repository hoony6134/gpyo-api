import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { trusteeKeygen } from "gpyo-crypto";
import { type Ctx, type Draft, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const DAY = 86_400_000;
const b64u = (n: number) => randomBytes(n).toString("base64url");
// 서버는 암호문을 열어 보지 못하므로, 모양만 맞는 임의의 값으로 시험한다
const passkeyWrap = () => ({ v: 1, salt: b64u(16), iv: b64u(12), ct: b64u(48) });
const phraseWrap = () => ({ v: 1, epk: b64u(32), iv: b64u(12), ct: b64u(48) });
const passkey = () => ({ credentialId: b64u(32), prfSalt: b64u(32) });
const phrase = () => ({ publicKey: b64u(32) });

describe("개표 위원 키 보관소", () => {
  let ctx: Ctx;
  let org: Org;
  let d1: Draft;
  let d2: Draft;
  let voter: { token: string; id: string };
  const E = (d: Draft) => `/elections/${d.electionId}`;
  const esc = (d: Draft) => `${E(d)}/trustees/me/escrow`;
  // 위원0 = 계정 A (패스키 + 복구 문구), 위원1 = 계정 B (복구 문구만)
  const A = () => d1.trustees[0];
  const B = () => d1.trustees[1];
  const kA1 = () => keys.a1;
  const keys = {} as { a1: ReturnType<typeof trusteeKeygen>; a2: ReturnType<typeof trusteeKeygen>; b1: ReturnType<typeof trusteeKeygen>; b2: ReturnType<typeof trusteeKeygen> };
  const first = { passkey: passkeyWrap(), phrase: phraseWrap() };

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    d1 = await setupDraft(ctx, org);
    d2 = await setupDraft(ctx, org); // 같은 두 사람이 두 번째 선거의 위원이기도 하다
    voter = await ctx.login(sid(1));
    keys.a1 = trusteeKeygen(d1.electionId, 0);
    keys.a2 = trusteeKeygen(d2.electionId, 0);
    keys.b1 = trusteeKeygen(d1.electionId, 1);
    keys.b2 = trusteeKeygen(d2.electionId, 1);
  });
  after(() => ctx.close());

  it("로그인하지 않으면 아무것도 못 한다", async () => {
    for (const [m, p] of [["GET", "/me/key-vault"], ["PUT", "/me/key-vault"], ["GET", "/me/key-vault/escrows"], ["GET", esc(d1)], ["PUT", esc(d1)], ["POST", `${esc(d1)}/verified`]] as const) {
      const r = await ctx.call(m, p, m === "GET" ? {} : { body: {} });
      assert.equal(r.status, 401, `${m} ${p}`);
    }
  });

  it("보관소를 처음 만들 때는 복구 문구가 꼭 있어야 하고, 패스키가 있으면 인증값도 있어야 한다", async () => {
    const empty = await ctx.call("GET", "/me/key-vault", { token: A().token });
    assert.deepEqual(empty.body, { format: "gpyo-key-vault/v1", passkey: null, phrase: null, escrows: [] });
    // 보관소가 없으면 맡길 수 없다
    const early = await ctx.call("PUT", esc(d1), { token: A().token, body: { expect: { passkeyGen: 0, phraseGen: 0 }, h: kA1().pub.h, phrase: phraseWrap() } });
    assert.equal(early.body.code, "VAULT_NOT_SET");

    const expect = { passkeyGen: 0, phraseGen: 0 };
    const put = (body: unknown, token = A().token) => ctx.call("PUT", "/me/key-vault", { token, body });
    assert.equal((await put({ expect, escrows: [] })).body.code, "NOTHING_TO_CHANGE");
    assert.equal((await put({ expect, passkey: passkey(), phraseTag: b64u(32), escrows: [] })).body.code, "PHRASE_REQUIRED");
    assert.equal((await put({ expect, passkey: passkey(), phrase: phrase(), escrows: [] })).body.code, "PHRASE_TAG_REQUIRED");
    assert.equal((await put({ expect, phrase: phrase(), phraseTag: b64u(32), escrows: [] })).body.code, "PHRASE_TAG_REQUIRED");
    assert.equal((await put({ expect, passkey: { credentialId: "x", prfSalt: "y" }, phrase: phrase(), phraseTag: b64u(32), escrows: [] })).body.code, "VALIDATION_FAILED");
    assert.equal((await put({ expect: { passkeyGen: 1, phraseGen: 1 }, phrase: phrase(), escrows: [] })).body.code, "VAULT_CHANGED");

    const pk = passkey();
    const ph = phrase();
    const tag = b64u(32);
    const made = await put({ expect, passkey: pk, phrase: ph, phraseTag: tag, escrows: [] });
    assert.equal(made.status, 200);
    assert.deepEqual({ ...made.body.passkey, setAt: null }, { ...pk, gen: 1, setAt: null });
    assert.deepEqual({ ...made.body.phrase, setAt: null }, { ...ph, tag, gen: 1, setAt: null });
    // 같은 요청을 다시 보내면(예: 두 탭) 받지 않는다: 패스키는 계정에 하나뿐이다
    assert.equal((await put({ expect, passkey: passkey(), phrase: phrase(), phraseTag: b64u(32), escrows: [] })).body.code, "VAULT_CHANGED");

    // 계정 B 는 PRF 를 못 쓰는 기기: 복구 문구만
    const b = await put({ expect, phrase: phrase(), escrows: [] }, B().token);
    assert.equal(b.status, 200);
    assert.equal(b.body.passkey, null);
    assert.equal(b.body.phrase.tag, null);
  });

  it("위원 본인만 맡길 수 있고, 등록된 수단 전부로 감싼 것만 받는다", async () => {
    const expect = { passkeyGen: 1, phraseGen: 1 };
    const body = { expect, h: kA1().pub.h, ...first };
    for (const who of [voter, org.orgAdmin, org.admin]) {
      const r = await ctx.call("PUT", esc(d1), { token: who.token, body });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "NOT_TRUSTEE");
    }
    assert.equal((await ctx.call("PUT", "/elections/nope/trustees/me/escrow", { token: A().token, body })).status, 404);
    assert.equal((await ctx.call("PUT", esc(d1), { token: A().token, body: { ...body, expect: { passkeyGen: 2, phraseGen: 1 } } })).body.code, "VAULT_CHANGED");
    assert.equal((await ctx.call("PUT", esc(d1), { token: A().token, body: { expect, h: kA1().pub.h, phrase: phraseWrap() } })).body.code, "WRAP_MISMATCH");
    // B 는 패스키가 없으므로 패스키로 감싼 것을 낼 수 없다
    assert.equal((await ctx.call("PUT", esc(d1), { token: B().token, body: { ...body, expect: { passkeyGen: 0, phraseGen: 1 }, h: keys.b1.pub.h } })).body.code, "WRAP_MISMATCH");
    // 크기와 형식
    for (const bad of [
      { ...body, passkey: { ...first.passkey, ct: b64u(2000) } },
      { ...body, passkey: { ...first.passkey, v: 2 } },
      { ...body, phrase: { ...first.phrase, epk: "short" } },
      { ...body, h: "zz" },
      { ...body, x: "00".repeat(32) },
    ])
      assert.equal((await ctx.call("PUT", esc(d1), { token: A().token, body: bad })).body.code, "VALIDATION_FAILED");

    const ok = await ctx.call("PUT", esc(d1), { token: A().token, body });
    assert.equal(ok.status, 200);
    assert.deepEqual(
      { format: ok.body.format, electionId: ok.body.electionId, index: ok.body.index, h: ok.body.h, passkey: ok.body.passkey, phrase: ok.body.phrase },
      { format: "gpyo-trustee-escrow/v1", electionId: d1.electionId, index: 0, h: kA1().pub.h, ...first },
    );
  });

  it("맡긴 본인만 읽는다: 다른 위원, 관리자, 로그인하지 않은 사람은 못 읽는다", async () => {
    // 공개키를 내기 전에도 방금 맡긴 것을 되읽어 확인할 수 있다
    const mine = await ctx.call("GET", `${esc(d1)}?h=${kA1().pub.h}`, { token: A().token });
    assert.equal(mine.status, 200);
    assert.deepEqual(mine.body.passkey, first.passkey);
    assert.deepEqual(mine.body.phrase, first.phrase);
    assert.equal((await ctx.call("GET", esc(d1), { token: A().token })).status, 200);

    // 같은 선거의 다른 위원은 자기 것만 찾는다(없으므로 404). 남의 공개키를 대도 마찬가지다
    for (const q of ["", `?h=${kA1().pub.h}`]) {
      const other = await ctx.call("GET", esc(d1) + q, { token: B().token });
      assert.equal(other.status, 404);
      assert.equal(other.body.code, "ESCROW_NOT_FOUND");
    }
    for (const who of [voter, org.orgAdmin, org.admin]) {
      const r = await ctx.call("GET", esc(d1), { token: who.token });
      assert.equal(r.status, 403);
      assert.equal(r.body.code, "NOT_TRUSTEE");
      assert.deepEqual((await ctx.call("GET", "/me/key-vault/escrows", { token: who.token })).body, []);
      assert.equal((await ctx.call("POST", `${esc(d1)}/verified`, { token: who.token, body: { h: kA1().pub.h, factor: "passkey" } })).status, 403);
    }
    assert.equal((await ctx.call("GET", esc(d1))).status, 401);
    assert.equal((await ctx.call("GET", `${esc(d1)}?h=zz`, { token: A().token })).body.code, "VALIDATION_FAILED");

    // 다른 응답에는 암호문이 실리지 않는다
    const elsewhere = [
      await ctx.call("GET", E(d1), { token: A().token }),
      await ctx.call("GET", `${E(d1)}/admin`, { token: org.orgAdmin.token }),
      await ctx.call("GET", "/elections", { token: A().token }),
      await ctx.call("GET", "/me", { token: A().token }),
      await ctx.call("GET", "/me/key-vault", { token: A().token }),
      await ctx.call("GET", `/audit?electionId=${d1.electionId}`, { token: org.admin.token }),
    ];
    for (const r of elsewhere) {
      assert.equal(r.status, 200);
      const text = JSON.stringify(r.body);
      for (const secret of [first.passkey.ct, first.phrase.ct, first.phrase.epk]) assert.ok(!text.includes(secret));
    }
    const list = await ctx.call("GET", "/me/key-vault", { token: A().token });
    assert.deepEqual(
      list.body.escrows.map((e: Record<string, unknown>) => ({ ...e, updatedAt: null })),
      [{ electionId: d1.electionId, title: "제16대 G하우스장 선거", status: "DRAFT", index: 0, h: kA1().pub.h, registered: false, passkey: true, passkeyVerifiedAt: null, phraseVerifiedAt: null, updatedAt: null }],
    );
  });

  it("풀어 봤다고 알리면 시각이 남고, 초안에서는 덮어쓸 수 있으며, 다른 공개키를 내면 옛 보관분은 지워진다", async () => {
    const v = await ctx.call("POST", `${esc(d1)}/verified`, { token: A().token, body: { h: kA1().pub.h, factor: "passkey" } });
    assert.equal(v.status, 200);
    assert.ok(v.body.passkeyVerifiedAt);
    assert.equal(v.body.phraseVerifiedAt, null);
    assert.equal((await ctx.call("POST", `${esc(d1)}/verified`, { token: A().token, body: { h: kA1().pub.h, factor: "file" } })).body.code, "VALIDATION_FAILED");

    // 같은 키를 다시 맡기면 덮어쓰고, 확인 시각은 지워진다
    const expect = { passkeyGen: 1, phraseGen: 1 };
    const again = { passkey: passkeyWrap(), phrase: phraseWrap() };
    const r = await ctx.call("PUT", esc(d1), { token: A().token, body: { expect, h: kA1().pub.h, ...again } });
    assert.deepEqual([r.status, r.body.passkey, r.body.passkeyVerifiedAt], [200, again.passkey, null]);

    // 공개키를 낸 뒤 키를 다시 만든다: 새 보관분을 먼저 맡겨도 등록된 키의 보관분은 남아 있다
    assert.equal((await ctx.call("POST", `${E(d1)}/trustees/me/key`, { token: A().token, body: kA1().pub })).status, 200);
    const next = trusteeKeygen(d1.electionId, 0);
    const nextWraps = { passkey: passkeyWrap(), phrase: phraseWrap() };
    assert.equal((await ctx.call("PUT", esc(d1), { token: A().token, body: { expect, h: next.pub.h, ...nextWraps } })).status, 200);
    assert.deepEqual((await ctx.call("GET", esc(d1), { token: A().token })).body.passkey, again.passkey);
    assert.equal((await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows.length, 2);
    // 새 공개키를 내면 옛 키의 보관분은 사라진다
    assert.equal((await ctx.call("POST", `${E(d1)}/trustees/me/key`, { token: A().token, body: next.pub })).status, 200);
    const list = (await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows;
    assert.deepEqual(list.map((e: { h: string; registered: boolean }) => [e.h, e.registered]), [[next.pub.h, true]]);
    assert.deepEqual((await ctx.call("GET", esc(d1), { token: A().token })).body.passkey, nextWraps.passkey);
    keys.a1 = next;
    Object.assign(first, nextWraps);
  });

  it("패스키 하나로 두 선거의 키를 맡기고, 패스키를 바꿀 때는 둘 다 다시 감싸야 한다", async () => {
    const expect = { passkeyGen: 1, phraseGen: 1 };
    const second = { passkey: passkeyWrap(), phrase: phraseWrap() };
    assert.equal((await ctx.call("PUT", esc(d2), { token: A().token, body: { expect, h: keys.a2.pub.h, ...second } })).status, 200);
    const before = await ctx.call("GET", "/me/key-vault", { token: A().token });
    assert.equal(before.body.passkey.gen, 1);
    assert.equal(before.body.escrows.length, 2);

    const all = await ctx.call("GET", "/me/key-vault/escrows", { token: A().token });
    assert.deepEqual(all.body.map((e: { electionId: string; h: string }) => [e.electionId, e.h]), [[d1.electionId, keys.a1.pub.h], [d2.electionId, keys.a2.pub.h]]);
    assert.deepEqual(all.body[1].passkey, second.passkey);

    const pk = passkey();
    const tag = b64u(32);
    const w1 = passkeyWrap();
    const w2 = passkeyWrap();
    const put = (escrows: unknown[], extra: Record<string, unknown> = {}) =>
      ctx.call("PUT", "/me/key-vault", { token: A().token, body: { expect, passkey: pk, phraseTag: tag, escrows, ...extra } });
    const e1 = { electionId: d1.electionId, h: keys.a1.pub.h, passkey: w1 };
    const e2 = { electionId: d2.electionId, h: keys.a2.pub.h, passkey: w2 };
    // 하나라도 빠지거나, 다른 것이 섞이거나, 바꾸지 않는 수단의 암호문이 끼면 아무것도 바꾸지 않는다
    for (const escrows of [[], [e1], [e1, e1], [e1, { ...e2, h: keys.b2.pub.h }], [e1, { ...e2, passkey: undefined }], [e1, { ...e2, phrase: phraseWrap() }], [e1, e2, { electionId: "x", h: keys.a2.pub.h, passkey: w2 }]]) {
      const r = await put(escrows);
      assert.equal(r.status, 422);
      assert.equal(r.body.code, "REWRAP_INCOMPLETE");
    }
    assert.equal((await put([e1, e2], { phraseTag: undefined })).body.code, "PHRASE_TAG_REQUIRED");
    const same = await ctx.call("GET", "/me/key-vault/escrows", { token: A().token });
    assert.deepEqual(same.body, all.body);
    assert.equal((await ctx.call("GET", "/me/key-vault", { token: A().token })).body.passkey.credentialId, before.body.passkey.credentialId);

    const done = await put([e2, e1]);
    assert.equal(done.status, 200);
    assert.deepEqual([done.body.passkey.credentialId, done.body.passkey.gen, done.body.phrase.gen, done.body.phrase.tag], [pk.credentialId, 2, 1, tag]);
    const after = (await ctx.call("GET", "/me/key-vault/escrows", { token: A().token })).body;
    assert.deepEqual(after.map((e: { passkey: unknown }) => e.passkey), [w1, w2]);
    // 복구 문구로 감싼 것은 그대로다
    assert.deepEqual(after.map((e: { phrase: unknown }) => e.phrase), [first.phrase, second.phrase]);
    // 옛 세대를 보고 만든 요청은 받지 않는다
    assert.equal((await put([e1, e2])).body.code, "VAULT_CHANGED");
    assert.equal((await ctx.call("PUT", esc(d2), { token: A().token, body: { expect, h: keys.a2.pub.h, ...second } })).body.code, "VAULT_CHANGED");

    // 복구 문구를 바꿀 때도 같다
    const now = { passkeyGen: 2, phraseGen: 1 };
    const ph = phrase();
    const p1 = phraseWrap();
    const p2 = phraseWrap();
    const half = await ctx.call("PUT", "/me/key-vault", { token: A().token, body: { expect: now, phrase: ph, phraseTag: b64u(32), escrows: [{ electionId: d1.electionId, h: keys.a1.pub.h, phrase: p1 }] } });
    assert.equal(half.body.code, "REWRAP_INCOMPLETE");
    const full = await ctx.call("PUT", "/me/key-vault", {
      token: A().token,
      body: { expect: now, phrase: ph, phraseTag: b64u(32), escrows: [{ electionId: d1.electionId, h: keys.a1.pub.h, phrase: p1 }, { electionId: d2.electionId, h: keys.a2.pub.h, phrase: p2 }] },
    });
    assert.deepEqual([full.status, full.body.phrase.publicKey, full.body.phrase.gen, full.body.passkey.gen], [200, ph.publicKey, 2, 2]);
    assert.deepEqual((await ctx.call("GET", "/me/key-vault/escrows", { token: A().token })).body.map((e: { phrase: unknown; passkey: unknown }) => [e.passkey, e.phrase]), [[w1, p1], [w2, p2]]);
  });

  it("계정 A 의 보관분은 계정 B 에게 보이지 않고, B 가 바꿀 수도 없다", async () => {
    const expect = { passkeyGen: 0, phraseGen: 1 };
    const mine = phraseWrap();
    assert.equal((await ctx.call("PUT", esc(d1), { token: B().token, body: { expect, h: keys.b1.pub.h, phrase: mine } })).status, 200);
    const all = await ctx.call("GET", "/me/key-vault/escrows", { token: B().token });
    assert.deepEqual(all.body.map((e: { h: string; passkey: unknown }) => [e.h, e.passkey]), [[keys.b1.pub.h, null]]);
    // B 가 복구 문구를 바꾸면서 A 의 보관분을 끼워 넣어도 받지 않는다
    const r = await ctx.call("PUT", "/me/key-vault", {
      token: B().token,
      body: { expect, phrase: phrase(), escrows: [{ electionId: d1.electionId, h: keys.b1.pub.h, phrase: phraseWrap() }, { electionId: d1.electionId, h: keys.a1.pub.h, phrase: phraseWrap() }] },
    });
    assert.equal(r.body.code, "REWRAP_INCOMPLETE");
    // B 가 나중에 PRF 를 쓸 수 있는 기기에서 패스키를 더한다: 가진 보관분 전부를 패스키로도 감싸야 한다
    const pk = passkey();
    assert.equal((await ctx.call("PUT", "/me/key-vault", { token: B().token, body: { expect, passkey: pk, phraseTag: b64u(32), escrows: [] } })).body.code, "REWRAP_INCOMPLETE");
    const w = passkeyWrap();
    const added = await ctx.call("PUT", "/me/key-vault", { token: B().token, body: { expect, passkey: pk, phraseTag: b64u(32), escrows: [{ electionId: d1.electionId, h: keys.b1.pub.h, passkey: w }] } });
    assert.deepEqual([added.status, added.body.passkey.gen, added.body.escrows[0].passkey], [200, 1, true]);
    const got = await ctx.call("GET", `${esc(d1)}?h=${keys.b1.pub.h}`, { token: B().token });
    assert.deepEqual([got.body.passkey, got.body.phrase], [w, mine]);
  });

  it("확정된 뒤에는 읽기만 된다. 보관분이 없던 위원은 등록된 키를 한 번만 넣을 수 있다", async () => {
    // 두 번째 선거: A 는 맡겼고 B 는 파일로만 보관했다
    assert.equal((await ctx.call("POST", `${E(d2)}/trustees/me/key`, { token: A().token, body: keys.a2.pub })).status, 200);
    assert.equal((await ctx.call("POST", `${E(d2)}/trustees/me/key`, { token: B().token, body: keys.b2.pub })).status, 200);
    assert.equal((await ctx.call("POST", `${E(d2)}/freeze`, { token: org.orgAdmin.token })).status, 200);

    const a = { expect: { passkeyGen: 2, phraseGen: 2 }, passkey: passkeyWrap(), phrase: phraseWrap() };
    const stored = (await ctx.call("GET", esc(d2), { token: A().token })).body;
    for (const h of [keys.a2.pub.h, trusteeKeygen(d2.electionId, 0).pub.h]) {
      const r = await ctx.call("PUT", esc(d2), { token: A().token, body: { ...a, h } });
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "ESCROW_READ_ONLY");
    }
    const still = (await ctx.call("GET", esc(d2), { token: A().token })).body;
    assert.deepEqual([still.passkey, still.phrase], [stored.passkey, stored.phrase]);
    // 확인은 확정 뒤에도 할 수 있다
    assert.ok((await ctx.call("POST", `${esc(d2)}/verified`, { token: A().token, body: { h: keys.a2.pub.h, factor: "phrase" } })).body.phraseVerifiedAt);
    // 잠금 수단을 바꾸는 일(다시 감싸기)도 확정 뒤에 된다: 공개키는 그대로다
    const all = (await ctx.call("GET", "/me/key-vault/escrows", { token: A().token })).body as { electionId: string; h: string }[];
    const re = await ctx.call("PUT", "/me/key-vault", {
      token: A().token,
      body: { expect: { passkeyGen: 2, phraseGen: 2 }, passkey: passkey(), phraseTag: b64u(32), escrows: all.map((e) => ({ electionId: e.electionId, h: e.h, passkey: passkeyWrap() })) },
    });
    assert.deepEqual([re.status, re.body.passkey.gen], [200, 3]);

    const b = { expect: { passkeyGen: 1, phraseGen: 1 }, passkey: passkeyWrap(), phrase: phraseWrap() };
    assert.equal((await ctx.call("PUT", esc(d2), { token: B().token, body: { ...b, h: keys.b1.pub.h } })).body.code, "ESCROW_KEY_MISMATCH");
    assert.equal((await ctx.call("PUT", esc(d2), { token: B().token, body: { ...b, h: keys.b2.pub.h } })).status, 200);
    assert.equal((await ctx.call("PUT", esc(d2), { token: B().token, body: { ...b, h: keys.b2.pub.h, phrase: phraseWrap() } })).body.code, "ESCROW_READ_ONLY");
    assert.deepEqual((await ctx.call("GET", esc(d2), { token: B().token })).body.phrase, b.phrase);
  });

  it("보관소를 비우면 초안에 낸 공개키도 거둬지고, 확정된 선거의 키가 있으면 비울 수 없다", async () => {
    const d3 = await setupDraft(ctx, org);
    const C = await ctx.login(sid(77));
    assert.equal((await ctx.call("DELETE", "/me/key-vault")).status, 401);
    // 보관소가 없어도 비우기는 그냥 성공한다
    assert.equal((await ctx.call("DELETE", "/me/key-vault", { token: C.token })).status, 200);
    assert.equal((await ctx.call("PUT", `${E(d3)}/trustees`, { token: org.orgAdmin.token, body: { userIds: [C.id] } })).status, 200);
    const k = trusteeKeygen(d3.electionId, 0);
    let v = await ctx.call("PUT", "/me/key-vault", { token: C.token, body: { expect: { passkeyGen: 0, phraseGen: 0 }, phrase: phrase(), escrows: [] } });
    assert.equal(v.status, 200);
    assert.equal((await ctx.call("PUT", esc(d3), { token: C.token, body: { expect: { passkeyGen: 0, phraseGen: 1 }, h: k.pub.h, phrase: phraseWrap() } })).status, 200);
    assert.equal((await ctx.call("POST", `${E(d3)}/trustees/me/key`, { token: C.token, body: k.pub })).status, 200);
    v = await ctx.call("DELETE", "/me/key-vault", { token: C.token });
    assert.equal(v.status, 200);
    assert.equal(v.body.phrase, null);
    assert.deepEqual(v.body.escrows, []);
    const tr = await ctx.prisma.trustee.findFirstOrThrow({ where: { electionId: d3.electionId, userId: C.id } });
    assert.equal(tr.publicKey, null);
    assert.equal(tr.keySubmittedAt, null);
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "keyvault.reset", actorId: C.id }, orderBy: { seq: "desc" } });
    assert.deepEqual(log.detail, { escrows: 1, keysWithdrawn: 1, hadPasskey: false });
    // 다시 처음부터 만들 수 있다
    assert.equal((await ctx.call("PUT", "/me/key-vault", { token: C.token, body: { expect: { passkeyGen: 0, phraseGen: 0 }, phrase: phrase(), escrows: [] } })).status, 200);
    // 확정된 선거의 키가 맡겨져 있으면 거부한다
    assert.equal((await ctx.call("PUT", esc(d3), { token: C.token, body: { expect: { passkeyGen: 0, phraseGen: 1 }, h: k.pub.h, phrase: phraseWrap() } })).status, 200);
    await ctx.prisma.election.update({ where: { id: d3.electionId }, data: { status: "FROZEN" } });
    const no = await ctx.call("DELETE", "/me/key-vault", { token: C.token });
    assert.equal(no.status, 409);
    assert.equal(no.body.code, "VAULT_IN_USE");
    assert.equal((await ctx.call("GET", "/me/key-vault", { token: C.token })).body.escrows.length, 1);
    // 선거가 어떤 식으로든 끝나면 다시 비울 수 있다
    await ctx.prisma.election.update({ where: { id: d3.electionId }, data: { status: "CANCELLED" } });
    const yes = await ctx.call("DELETE", "/me/key-vault", { token: C.token });
    assert.equal(yes.status, 200);
    assert.deepEqual(yes.body.escrows, []);
  });

  it("위원을 다시 지정하면 보관분도 지워진다", async () => {
    assert.equal((await ctx.call("GET", `${esc(d1)}?h=${keys.b1.pub.h}`, { token: B().token })).status, 200);
    const r = await ctx.call("PUT", `${E(d1)}/trustees`, { token: org.orgAdmin.token, body: { userIds: [B().id, A().id] } });
    assert.equal(r.status, 200);
    assert.equal((await ctx.call("GET", esc(d1), { token: A().token })).body.code, "ESCROW_NOT_FOUND");
    const list = (await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows;
    assert.deepEqual(list.map((e: { electionId: string }) => e.electionId), [d2.electionId]);
  });

  it("공표하고 30일이 지나거나 미개표로 끝난 선거의 보관분은 지운다", async () => {
    const count = () => ctx.prisma.trusteeKeyEscrow.count({ where: { electionId: d2.electionId } });
    assert.equal(await count(), 2);
    await ctx.prisma.election.update({ where: { id: d2.electionId }, data: { status: "PUBLISHED" } });
    await ctx.prisma.tallyResult.create({
      data: {
        electionId: d2.electionId, electorateCount: 5, issuedCount: 0, ballotCount: 0, errorRatePct: 0, robustToError: true, counts: [], outcome: {},
        boardHeadHash: "00", publishedAt: ctx.clock.now(),
      },
    });
    ctx.clock.advance(29 * DAY);
    assert.equal((await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows.length, 1);
    // 공표된 선거의 보관분은 새로 넣을 수도 없다
    ctx.clock.advance(2 * DAY);
    assert.deepEqual((await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows, []);
    assert.equal(await count(), 0);
    assert.equal((await ctx.call("GET", esc(d2), { token: B().token })).body.code, "ESCROW_NOT_FOUND");
    const b = { expect: { passkeyGen: 1, phraseGen: 1 }, h: keys.b2.pub.h, passkey: passkeyWrap(), phrase: phraseWrap() };
    assert.equal((await ctx.call("PUT", esc(d2), { token: B().token, body: b })).body.code, "ESCROW_READ_ONLY");

    // 미개표 종결: 바로 지운다
    const d3 = await setupDraft(ctx, org, { trustees: 2 });
    const k = trusteeKeygen(d3.electionId, 0);
    assert.equal((await ctx.call("PUT", esc(d3), { token: A().token, body: { expect: { passkeyGen: 3, phraseGen: 2 }, h: k.pub.h, passkey: passkeyWrap(), phrase: phraseWrap() } })).status, 200);
    await ctx.prisma.election.update({ where: { id: d3.electionId }, data: { status: "CLOSED_UNOPENED" } });
    assert.deepEqual((await ctx.call("GET", "/me/key-vault", { token: A().token })).body.escrows, []);
  });

  it("감사 로그에는 누가 무엇을 했는지만 남고, 암호문과 잠금 수단의 값은 남지 않는다", async () => {
    const rows = await ctx.prisma.auditLog.findMany({ where: { OR: [{ action: { startsWith: "keyvault." } }, { action: { startsWith: "election.trustee.escrow." } }] } });
    const actions = new Set(rows.map((r) => r.action));
    for (const a of [
      "keyvault.passkey.set", "keyvault.passkey.replace", "keyvault.phrase.set", "keyvault.phrase.replace", "keyvault.put.denied", "keyvault.reset", "keyvault.reset.denied", "keyvault.escrows.read", "keyvault.escrow.purge",
      "election.trustee.escrow.put", "election.trustee.escrow.put.denied", "election.trustee.escrow.read", "election.trustee.escrow.read.denied", "election.trustee.escrow.verified",
    ])
      assert.ok(actions.has(a), a);
    const keysSeen = new Set(rows.flatMap((r) => Object.keys((r.detail ?? {}) as object)));
    assert.deepEqual([...keysSeen].sort(), ["count", "elections", "escrows", "factor", "factors", "gen", "given", "h", "hadPasskey", "index", "keysWithdrawn", "reason", "replaced", "stored"]);
    assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
  });
});
