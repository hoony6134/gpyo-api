// 문턱 방식(t-of-n)의 개표 위원 키: 설정, 키 절차, 확정, 마감 공고, 개표. 전원 방식이 그대로인지도 함께 본다.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import {
  type BoardJson, type DealRecord, decryptionsRequired, dkgNewSecret, dkgRound1, dkgStatus, dkgStep, electionKey, electionPublicKey, genesisOf, type KeygenJson, keyMode,
} from "gpyo-crypto";
import { resumeBoardCheck } from "../src/elections/board-check.js";
import { orderedElectionJson } from "../src/elections/elections.service.js";
import { dealWithBadShare, falseComplaint } from "./dkg-forge.js";
import { type Ctx, type Draft, freeze, freezeThreshold, keygenTurn, obtainToken, type Org, runKeygen, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const YES_NO = [{ title: "안건", type: "YES_NO" }];

describe("문턱 방식의 개표 위원 키", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  const E = (d: Draft) => `/elections/${d.electionId}`;
  const view = async (d: Draft, token = t) => (await ctx.call("GET", `${E(d)}/keygen`, { token })).body;
  const post = (d: Draft, i: number, kind: string, record: unknown, ceremony: string, extra: Record<string, unknown> = {}) =>
    ctx.call("POST", `${E(d)}/keygen`, { token: d.trustees[i].token, body: { ceremony, kind, record, ...extra } });
  const draft = (o: Parameters<typeof setupDraft>[2] = {}) =>
    setupDraft(ctx, org, { count: 4, trustees: 3, threshold: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, contests: YES_NO, rules: { revote: false, allowEarlyClose: true }, ...o });
  const stored = async (d: Draft) => (await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } }));

  describe("설정", () => {
    const body = (extra: Record<string, unknown>, versionId: string) => ({
      title: "문턱", opensAt: new Date(Date.now() + HOUR).toISOString(), closesAt: new Date(Date.now() + 2 * HOUR).toISOString(),
      contests: YES_NO, rules: {}, groupVersionId: versionId, turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET", ...extra,
    });

    it("기본은 전원 방식이고, t 는 2 이상이어야 하며, 기명투표에는 고를 수 없다", async () => {
      const d = await setupDraft(ctx, org, { count: 3, trustees: 2 });
      const row = await stored(d);
      assert.deepEqual({ keyMode: row.keyMode, keyThreshold: row.keyThreshold, keygen: row.keygen }, { keyMode: "ALL", keyThreshold: null, keygen: null });
      const mk = (extra: Record<string, unknown>) => ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t, body: body(extra, d.versionId) });
      for (const bad of [{ keyMode: "THRESHOLD", keyThreshold: 1 }, { keyMode: "THRESHOLD" }]) {
        const r = await mk(bad);
        assert.equal(r.status, 400);
        assert.equal(r.body.code, "INVALID_THRESHOLD");
      }
      assert.equal((await mk({ keyMode: "THRESHOLD", keyThreshold: 33 })).status, 400);
      assert.equal((await mk({ keyMode: "SOME", keyThreshold: 2 })).status, 400);
      const open = await mk({ keyMode: "THRESHOLD", keyThreshold: 2, ballotType: "OPEN" });
      assert.equal(open.body.code, "KEY_MODE_NOT_APPLICABLE");
      // 전원 방식에 t 를 보내면 버린다
      const all = await mk({ keyMode: "ALL", keyThreshold: 2 });
      assert.equal(all.status, 201);
      assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: all.body.id } })).keyThreshold, null);
      // 초안에서 고칠 때도 같다
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyMode: "THRESHOLD", keyThreshold: 1 } })).body.code, "INVALID_THRESHOLD");
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyMode: "THRESHOLD" } })).body.code, "INVALID_THRESHOLD");
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { ballotType: "OPEN", keyMode: "THRESHOLD", keyThreshold: 2 } })).body.code, "KEY_MODE_NOT_APPLICABLE");
    });

    it("위원이 t 명보다 적으면 절차를 시작하지 않고 확정도 받지 않는다. 위원을 채우면 시작한다", async () => {
      const d = await draft({ trustees: 2, threshold: 3 });
      assert.equal((await stored(d)).keygen, null);
      const v = await view(d);
      assert.deepEqual({ mode: v.mode, threshold: v.threshold, keygen: v.keygen, stage: v.stage }, { mode: "THRESHOLD", threshold: 3, keygen: null, stage: null });
      assert.equal((await post(d, 0, "key", { e: "00", sig: { c: "0", z: "0" } }, "c-x")).body.code, "KEYGEN_NOT_STARTED");
      assert.equal((await ctx.call("POST", `${E(d)}/keygen/restart`, { token: t })).body.code, "KEYGEN_NOT_STARTABLE");
      const fr = await ctx.call("POST", `${E(d)}/freeze`, { token: t });
      assert.equal(fr.status, 422);
      assert.equal(fr.body.code, "INVALID_THRESHOLD");
      const third = await ctx.login(sid(952), "위원2");
      assert.equal((await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: [...d.trustees.map((x) => x.id), third.id] } })).status, 200);
      const kg = (await view(d)).keygen as KeygenJson;
      assert.deepEqual({ t: kg.t, n: kg.n, keys: kg.keys }, { t: 3, n: 3, keys: [null, null, null] });
    });

    it("방식, t, 위원 명단이 바뀌면 새 이름의 절차로 처음부터 다시 한다", async () => {
      const d = await draft();
      const first = (await view(d)).keygen as KeygenJson;
      assert.match(first.ceremony, /^c-[0-9a-f]{24}$/);
      assert.equal(await keygenTurn(ctx, d, 0), "key");
      assert.ok((await stored(d)).keygenStartedAt);
      assert.equal((await ctx.prisma.trustee.findFirstOrThrow({ where: { electionId: d.electionId, index: 0 } })).keySubmittedAt !== null, true);

      // 관계없는 수정은 절차를 건드리지 않는다
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { title: "새 제목", keyMode: "THRESHOLD", keyThreshold: 2 } })).status, 200);
      assert.equal(((await view(d)).keygen as KeygenJson).ceremony, first.ceremony);
      // 같은 명단을 다시 보내도 그대로다
      assert.deepEqual((await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: d.trustees.map((x) => x.id) } })).body.resubmit, []);
      assert.equal(((await view(d)).keygen as KeygenJson).keys[0] !== null, true);

      // t 를 바꾼다
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyThreshold: 3 } })).status, 200);
      const second = (await view(d)).keygen as KeygenJson;
      assert.notEqual(second.ceremony, first.ceremony);
      assert.deepEqual({ t: second.t, n: second.n, keys: second.keys }, { t: 3, n: 3, keys: [null, null, null] });
      assert.equal((await ctx.prisma.trustee.findFirstOrThrow({ where: { electionId: d.electionId, index: 0 } })).keySubmittedAt, null);
      // 앞선 절차의 기록은 새 절차에 쓸 수 없다
      const old = dkgRound1(d.electionId, first, 0, d.trustees[0].x!);
      assert.equal((await post(d, 0, "key", old, first.ceremony)).body.code, "KEYGEN_RESTARTED");
      assert.equal((await post(d, 0, "key", old, second.ceremony)).body.code, "KEYGEN_REJECTED");

      // 위원 순서를 바꾼다
      assert.equal(await keygenTurn(ctx, d, 1), "key");
      const swapped = [d.trustees[1], d.trustees[0], d.trustees[2]];
      const put = await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: swapped.map((x) => x.id) } });
      assert.deepEqual(put.body.resubmit, [d.trustees[1].id]);
      const third = (await view(d)).keygen as KeygenJson;
      assert.notEqual(third.ceremony, second.ceremony);
      assert.deepEqual(third.keys, [null, null, null]);

      // 전원 방식으로 돌리면 기록이 사라지고, 다시 문턱 방식으로 오면 새 절차다
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyMode: "ALL" } })).status, 200);
      const row = await stored(d);
      assert.deepEqual({ keyMode: row.keyMode, keyThreshold: row.keyThreshold, keygen: row.keygen }, { keyMode: "ALL", keyThreshold: null, keygen: null });
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyMode: "THRESHOLD", keyThreshold: 2 } })).status, 200);
      assert.notEqual(((await view(d)).keygen as KeygenJson).ceremony, third.ceremony);
      const starts = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "election.keygen.start" }, orderBy: { seq: "asc" } });
      assert.deepEqual(starts.map((x) => (x.detail as { reason: string }).reason), ["TRUSTEES_CHANGED", "THRESHOLD_CHANGED", "TRUSTEES_CHANGED", "KEY_MODE_CHANGED"]);
    });
  });

  describe("키 절차", () => {
    let d: Draft;
    let kg: KeygenJson;

    it("위원과 관리자만 기록을 보고, 위원 본인만 자기 자리에 올린다", async () => {
      d = await draft();
      kg = (await view(d)).keygen;
      const outsider = await ctx.login(sid(1));
      assert.equal((await ctx.call("GET", `${E(d)}/keygen`, { token: outsider.token })).body.code, "NOT_TRUSTEE");
      assert.equal((await ctx.call("GET", `${E(d)}/keygen`)).status, 401);
      const rec = dkgRound1(d.electionId, kg, 0, dkgNewSecret());
      const r = await ctx.call("POST", `${E(d)}/keygen`, { token: outsider.token, body: { ceremony: kg.ceremony, kind: "key", record: rec } });
      assert.equal(r.status, 403);
      // 관리자도 위원이 아니면 올릴 수 없다
      assert.equal((await ctx.call("POST", `${E(d)}/keygen`, { token: t, body: { ceremony: kg.ceremony, kind: "key", record: rec } })).status, 403);
      // 위원 1 이 위원 0 의 자리에 맞는 기록을 올려도, 서버는 보낸 사람의 자리(1)에 대어 보므로 받지 않는다
      assert.equal((await post(d, 1, "key", rec, kg.ceremony)).body.code, "KEYGEN_REJECTED");
      assert.equal((await ctx.call("POST", `${E(d)}/keygen/restart`, { token: d.trustees[0].token })).status, 403);
      const me = await view(d, d.trustees[2].token);
      assert.equal(me.me, 2);
      assert.deepEqual(me.trustees, [{ index: 0, name: "위원0" }, { index: 1, name: "위원1" }, { index: 2, name: "위원2" }]);
      assert.equal((await view(d)).me, null);
    });

    it("자리는 한 번만 쓴다: 같은 기록은 다시 받고, 다른 기록은 받지 않는다", async () => {
      const x = (d.trustees[0].x = dkgNewSecret());
      const rec = dkgRound1(d.electionId, kg, 0, x);
      const keyId = "ab".repeat(32);
      const first = await post(d, 0, "key", rec, kg.ceremony, { keyId });
      assert.equal(first.status, 200);
      assert.deepEqual({ stage: first.body.stage, waiting: first.body.waiting, me: first.body.me }, { stage: "keys", waiting: [1, 2], me: 0 });
      assert.equal((await post(d, 0, "key", rec, kg.ceremony, { keyId })).status, 200);
      const other = await post(d, 0, "key", dkgRound1(d.electionId, kg, 0, dkgNewSecret()), kg.ceremony);
      assert.equal(other.status, 409);
      assert.equal(other.body.code, "KEYGEN_SLOT_TAKEN");
      assert.deepEqual(((await view(d)).keygen as KeygenJson).keys[0], rec);
      const row = await ctx.prisma.trustee.findFirstOrThrow({ where: { electionId: d.electionId, index: 0 } });
      assert.equal(row.publicKey, keyId, "비밀의 식별값을 적어 둔다");
      // 단계를 건너뛴 기록, 모양이 틀린 기록
      assert.equal((await post(d, 0, "confirm", { sig: rec.sig }, kg.ceremony)).body.code, "KEYGEN_REJECTED");
      assert.equal((await post(d, 1, "key", { e: rec.e }, kg.ceremony)).body.code, "KEYGEN_REJECTED");
      assert.equal((await post(d, 1, "nope", rec, kg.ceremony)).body.code, "VALIDATION_FAILED");
      assert.equal((await post(d, 1, "complaint", { by: 0, against: 2, k: rec.e, proof: rec.sig }, kg.ceremony)).body.code, "KEYGEN_REJECTED");
      // 전원 방식의 공개키 제출은 받지 않는다
      assert.equal((await ctx.call("POST", `${E(d)}/trustees/me/key`, { token: d.trustees[1].token, body: { h: rec.e, pok: rec.sig } })).body.code, "KEY_MODE_THRESHOLD");
    });

    it("절차가 끝나기 전에는 확정할 수 없다", async () => {
      const fr = await ctx.call("POST", `${E(d)}/freeze`, { token: t });
      assert.equal(fr.status, 409);
      assert.equal(fr.body.code, "KEYGEN_INCOMPLETE");
      const admin = await ctx.call("GET", `${E(d)}/admin`, { token: t });
      assert.deepEqual(admin.body.keyMode, { mode: "THRESHOLD", threshold: 2, trustees: 3 });
      assert.deepEqual(
        { stage: admin.body.keygen.stage, waiting: admin.body.keygen.waiting, keys: admin.body.keygen.submitted.keys, verdicts: admin.body.keygen.verdicts, publicKey: admin.body.publicKey, required: admin.body.decryptionsRequired },
        { stage: "keys", waiting: [1, 2], keys: [true, false, false], verdicts: [], publicKey: null, required: 2 },
      );
      assert.deepEqual(admin.body.trustees.map((x: { keySubmitted: boolean }) => x.keySubmitted), [false, false, false]);
    });

    it("세 단계를 마치면 선거 공개키가 정해지고, DB 를 거친 기록으로 확정한다", async () => {
      const done = await runKeygen(ctx, d);
      const st = dkgStatus(d.electionId, done);
      assert.equal(st.stage, "complete");
      // jsonb 는 항목 순서를 바꿔 저장한다. 그래도 내보내는 기록은 언제나 같은 순서다.
      const raw = await ctx.prisma.$queryRaw<{ j: string }[]>`SELECT "keygen"::text AS j FROM "Election" WHERE "id" = ${d.electionId}`;
      assert.notEqual(raw[0].j.replace(/\s/g, ""), JSON.stringify(done), "DB 에는 다른 순서로 들어 있다");
      assert.deepEqual(Object.keys(done), ["mode", "t", "n", "ceremony", "keys", "deals", "confirms"]);
      assert.deepEqual(Object.keys(done.deals[0]!), ["commitments", "pok", "shares", "sig"]);
      const pk = electionPublicKey({ id: d.electionId, keygen: done } as never);
      const v = await view(d, d.trustees[1].token);
      assert.deepEqual({ stage: v.stage, waiting: v.waiting, publicKey: v.publicKey }, { stage: "complete", waiting: [], publicKey: pk });
      for (let i = 0; i < 3; i++) assert.equal(dkgStep(d.electionId, v.keygen, i, d.trustees[i].x!).action, "done");
      // 위원이 아닌 선거인에게도 방식과 공개키가 보인다(확정 전에는 선거인이 초안을 볼 수 없으므로 확정한 뒤에 본다)
      const admin = await ctx.call("GET", `${E(d)}/admin`, { token: t });
      assert.equal(admin.body.publicKey, pk);
      assert.deepEqual(admin.body.trustees.map((x: { keySubmitted: boolean }) => x.keySubmitted), [true, true, true]);

      const fr = await ctx.call("POST", `${E(d)}/freeze`, { token: t });
      assert.equal(fr.status, 200, JSON.stringify(fr.body));
      const election = ctx.box.registered.get(d.electionId)!.election;
      assert.deepEqual(Object.keys(election), ["id", "title", "contests", "issuerKey", "keygen", "allowRevote"]);
      assert.equal(JSON.stringify(election.keygen), JSON.stringify(done), "투표함에 등록한 기록은 위원들이 본 것과 글자까지 같다");
      assert.deepEqual(keyMode(election), { mode: "threshold", t: 2, n: 3 });
      electionKey(election);
      assert.equal(electionPublicKey(election), pk);
      const row = await stored(d);
      assert.equal(row.encryptionPublicKey, pk);
      const voter = await ctx.login(sid(1));
      const detail = await ctx.call("GET", E(d), { token: voter.token });
      assert.deepEqual({ keyMode: detail.body.keyMode, publicKey: detail.body.publicKey, closing: detail.body.closing }, { keyMode: { mode: "THRESHOLD", threshold: 2, trustees: 3 }, publicKey: pk, closing: null });
      assert.equal(JSON.stringify(detail.body.election), JSON.stringify(election), "상세가 주는 선거 정보도 등록한 것과 같다");
      const mine = await ctx.call("GET", E(d), { token: d.trustees[0].token });
      assert.deepEqual(mine.body.me.trustee, { index: 0, keySubmitted: true, escrowKeyId: "ab".repeat(32) });
      const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.keygen.complete" } });
      assert.deepEqual(log.detail, { ceremony: done.ceremony, t: 2, n: 3, publicKey: pk });
      const frozen = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.freeze" } });
      assert.deepEqual(
        { keyMode: (frozen.detail as Record<string, unknown>).keyMode, threshold: (frozen.detail as Record<string, unknown>).threshold, ceremony: (frozen.detail as Record<string, unknown>).ceremony },
        { keyMode: "THRESHOLD", threshold: 2, ceremony: done.ceremony },
      );
    });

    it("확정한 뒤에는 기록을 올리거나 다시 시작할 수 없다", async () => {
      const done = (await view(d)).keygen as KeygenJson;
      assert.equal((await post(d, 0, "key", done.keys[0], done.ceremony)).body.code, "ELECTION_NOT_DRAFT");
      assert.equal((await ctx.call("POST", `${E(d)}/keygen/restart`, { token: t })).body.code, "ELECTION_NOT_DRAFT");
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyThreshold: 3 } })).status, 409);
    });

    it("위원 다섯이 동시에 올려도 기록이 사라지지 않는다", async () => {
      const d5 = await draft({ trustees: 5, threshold: 3 });
      for (const tr of d5.trustees) tr.x = dkgNewSecret();
      for (const stage of ["key", "deal", "confirm"]) {
        const now = (await view(d5)).keygen as KeygenJson;
        const res = await Promise.all(d5.trustees.map((tr, i) => {
          const step = dkgStep(d5.electionId, now, i, tr.x!);
          assert.equal(step.action, stage);
          return post(d5, i, stage, (step as { record: unknown }).record, now.ceremony);
        }));
        assert.deepEqual(res.map((r) => r.status), [200, 200, 200, 200, 200], JSON.stringify(res.map((r) => r.body.code)));
        const next = (await view(d5)).keygen as KeygenJson;
        const part = stage === "key" ? next.keys : stage === "deal" ? next.deals : next.confirms;
        assert.equal(part.filter((x) => x !== null).length, 5, `${stage}: 다섯 자리가 모두 찼다`);
      }
      assert.equal((await view(d5)).stage, "complete");
      assert.equal((await ctx.call("POST", `${E(d5)}/freeze`, { token: t })).status, 200);
    });
  });

  describe("보관소", () => {
    const b64u = (n: number) => randomBytes(n).toString("base64url");
    // 서버는 암호문을 열어 보지 못하므로 모양만 맞는 값으로 시험한다
    const wrap = () => ({ v: 1, epk: b64u(32), iv: b64u(12), ct: b64u(54) });

    it("위원의 비밀을 식별값으로 맡기고, 통신 키를 올릴 때 그 식별값을 등록한다. 다시 시작해도 맡긴 것은 남는다", async () => {
      const d = await setupDraft(ctx, org, { count: 3, trustees: 2, threshold: 2, opensInMs: -HOUR, contests: YES_NO });
      const me: Draft["trustees"][number] = await ctx.login(sid(960), "보관위원");
      const other = d.trustees[1];
      assert.equal((await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: [me.id, other.id] } })).status, 200);
      d.trustees[0] = me;
      const esc = `${E(d)}/trustees/me/escrow`;
      assert.equal((await ctx.call("PUT", "/me/key-vault", { token: me.token, body: { expect: { passkeyGen: 0, phraseGen: 0 }, phrase: { publicKey: b64u(32) }, escrows: [] } })).status, 200);
      const x = (me.x = dkgNewSecret());
      const keyId = createHash("sha256").update("id|" + x).digest("hex");
      const put = await ctx.call("PUT", esc, { token: me.token, body: { expect: { passkeyGen: 0, phraseGen: 1 }, h: keyId, phrase: wrap() } });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      const list = async () => (await ctx.call("GET", "/me/key-vault", { token: me.token })).body.escrows.map((r: { h: string; registered: boolean }) => [r.h, r.registered]);
      assert.deepEqual(await list(), [[keyId, false]]);

      const kg = (await view(d)).keygen as KeygenJson;
      assert.equal((await post(d, 0, "key", dkgRound1(d.electionId, kg, 0, x), kg.ceremony, { keyId })).status, 200);
      assert.equal((await post(d, 0, "key", dkgRound1(d.electionId, kg, 0, x), kg.ceremony, { keyId: "zz" })).body.code, "VALIDATION_FAILED");
      assert.deepEqual(await list(), [[keyId, true]]);
      assert.equal((await ctx.call("GET", esc, { token: me.token })).body.h, keyId);

      // 다시 시작하면 등록은 풀리지만 맡긴 비밀은 그대로 찾을 수 있다
      assert.equal((await ctx.call("POST", `${E(d)}/keygen/restart`, { token: t })).status, 200);
      assert.deepEqual(await list(), [[keyId, false]]);
      assert.equal((await ctx.call("GET", esc, { token: me.token })).body.h, keyId);
      const again = (await view(d)).keygen as KeygenJson;
      assert.equal((await post(d, 0, "key", dkgRound1(d.electionId, again, 0, x), again.ceremony, { keyId })).status, 200);
      await runKeygen(ctx, d);
      assert.equal((await ctx.call("POST", `${E(d)}/freeze`, { token: t })).status, 200);
      assert.deepEqual(await list(), [[keyId, true]]);
      // 확정한 뒤에는 다른 비밀을 맡길 수 없다
      const late = await ctx.call("PUT", esc, { token: me.token, body: { expect: { passkeyGen: 0, phraseGen: 1 }, h: "cd".repeat(32), phrase: wrap() } });
      assert.equal(late.status, 409);
    });

    it("방식을 바꾸면 맡겨 둔 키를 지운다", async () => {
      const d = await setupDraft(ctx, org, { count: 3, trustees: 2, opensInMs: -HOUR, contests: YES_NO });
      const me = d.trustees[0];
      const vault = (await ctx.call("GET", "/me/key-vault", { token: me.token })).body;
      if (!vault.phrase) await ctx.call("PUT", "/me/key-vault", { token: me.token, body: { expect: { passkeyGen: 0, phraseGen: 0 }, phrase: { publicKey: b64u(32) }, escrows: [] } });
      const gen = (await ctx.call("GET", "/me/key-vault", { token: me.token })).body.phrase.gen;
      const put = await ctx.call("PUT", `${E(d)}/trustees/me/escrow`, { token: me.token, body: { expect: { passkeyGen: 0, phraseGen: gen }, h: "ef".repeat(32), phrase: wrap() } });
      assert.equal(put.status, 200, JSON.stringify(put.body));
      assert.equal(await ctx.prisma.trusteeKeyEscrow.count({ where: { electionId: d.electionId } }), 1);
      const second = await ctx.login(sid(961), "둘째");
      assert.equal((await ctx.call("PUT", `${E(d)}/trustees`, { token: t, body: { userIds: [me.id, second.id] } })).status, 200);
      assert.equal((await ctx.call("PATCH", E(d), { token: t, body: { keyMode: "THRESHOLD", keyThreshold: 2 } })).status, 200);
      assert.equal(await ctx.prisma.trusteeKeyEscrow.count({ where: { electionId: d.electionId } }), 0);
    });
  });

  describe("불만과 다시 시작", () => {
    it("틀린 몫을 받은 위원이 불만을 올리면 절차는 무효가 되고, 관리자가 다시 시작한다", async () => {
      const d = await draft();
      for (let i = 0; i < 3; i++) assert.equal(await keygenTurn(ctx, d, i), "key");
      const kg = (await view(d)).keygen as KeygenJson;
      // 위원 0 이 위원 2 에게 틀린 몫을 보낸다
      const honest = dkgStep(d.electionId, kg, 0, d.trustees[0].x!);
      assert.equal(honest.action, "deal");
      const bad = dealWithBadShare(d.electionId, kg, 0, 2, d.trustees[0].x!, (honest as { record: DealRecord }).record);
      assert.equal((await post(d, 0, "deal", bad, kg.ceremony)).status, 200);
      assert.equal(await keygenTurn(ctx, d, 1), "deal");
      assert.equal(await keygenTurn(ctx, d, 2), "deal");
      assert.equal(await keygenTurn(ctx, d, 1), "confirm");
      // 남의 이름으로는 불만을 낼 수 없다
      const step = dkgStep(d.electionId, (await view(d)).keygen, 2, d.trustees[2].x!);
      assert.equal(step.action, "complaints");
      const complaint = (step as { records: unknown[] }).records[0];
      assert.equal((await post(d, 1, "complaint", complaint, kg.ceremony)).body.code, "KEYGEN_REJECTED");
      assert.equal(await keygenTurn(ctx, d, 2), "complaints");

      const v = await view(d, d.trustees[1].token);
      assert.deepEqual({ stage: v.stage, verdicts: v.verdicts, publicKey: v.publicKey }, { stage: "aborted", verdicts: [{ by: 2, against: 0, atFault: 0 }], publicKey: null });
      assert.equal(dkgStep(d.electionId, v.keygen, 1, d.trustees[1].x!).action, "aborted");
      const admin = await ctx.call("GET", `${E(d)}/admin`, { token: t });
      assert.deepEqual({ stage: admin.body.keygen.stage, verdicts: admin.body.keygen.verdicts }, { stage: "aborted", verdicts: [{ by: 2, against: 0, atFault: 0 }] });
      const abort = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "election.keygen.abort" } });
      assert.equal(abort.length, 1);
      assert.deepEqual((abort[0].detail as { verdicts: unknown }).verdicts, [{ by: 2, against: 0, atFault: 0 }]);

      const fr = await ctx.call("POST", `${E(d)}/freeze`, { token: t });
      assert.equal(fr.status, 409);
      assert.equal(fr.body.code, "KEYGEN_ABORTED");
      // 무효가 된 절차는 남은 위원이 확인을 올려도 살아나지 않는다
      assert.equal((await ctx.call("POST", `${E(d)}/freeze`, { token: t })).body.code, "KEYGEN_ABORTED");

      const re = await ctx.call("POST", `${E(d)}/keygen/restart`, { token: t });
      assert.equal(re.status, 200);
      assert.notEqual(re.body.keygen.ceremony, kg.ceremony);
      assert.deepEqual({ stage: re.body.stage, waiting: re.body.waiting, verdicts: re.body.verdicts }, { stage: "keys", waiting: [0, 1, 2], verdicts: [] });
      // 같은 비밀로 새 절차를 끝까지 치른다
      const election = await freezeThreshold(ctx, org, d);
      assert.equal(election.keygen!.ceremony, re.body.keygen.ceremony);
      assert.equal(election.keygen!.complaints, undefined);
    });

    it("거짓 불만도 절차를 무효로 만들고, 잘못한 쪽은 불만을 낸 위원으로 나온다", async () => {
      const d = await draft();
      for (let r = 0; r < 2; r++) for (let i = 0; i < 3; i++) await keygenTurn(ctx, d, i);
      const kg = (await view(d)).keygen as KeygenJson;
      assert.equal((await view(d)).stage, "confirms");
      const lie = falseComplaint(d.electionId, kg, 1, 0, d.trustees[1].x!);
      assert.equal((await post(d, 1, "complaint", lie, kg.ceremony)).status, 200);
      assert.equal((await post(d, 1, "complaint", lie, kg.ceremony)).status, 200, "같은 불만을 다시 올려도 된다");
      const v = await view(d);
      assert.deepEqual({ stage: v.stage, verdicts: v.verdicts }, { stage: "aborted", verdicts: [{ by: 1, against: 0, atFault: 1 }] });
      assert.equal((await ctx.call("POST", `${E(d)}/freeze`, { token: t })).body.code, "KEYGEN_ABORTED");
    });
  });

  describe("마감 공고와 개표", () => {
    /** 2-of-3 선거를 열고 세 명이 투표한 뒤 조기 종료한다 */
    async function closed(o: Parameters<typeof setupDraft>[2] = {}) {
      const d = await draft(o);
      const election = await freezeThreshold(ctx, org, d);
      const choices = [[0], [1], [0]];
      for (const n of [1, 2, 3]) {
        const tk = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
        assert.equal(tk.res.status, 200);
        ctx.box.cast(d.electionId, tk.token, tk.signature!, choices[n - 1]);
      }
      return { d, election };
    }
    const close = (d: Draft) => ctx.call("POST", `${E(d)}/close`, { token: t });
    const secrets = (d: Draft) => d.trustees.map((x) => x.x!);

    it("마감 공고: 끝난 뒤의 기록 수와 체인 해시를 한 번 적어 두고 누구에게나 보여 준다", async () => {
      const { d, election } = await closed();
      const before = await ctx.call("GET", `${E(d)}/closing`);
      const { electionFingerprint, trustees: holders, ...rest } = before.body;
      assert.deepEqual(rest, { id: d.electionId, status: "OPEN", visibility: "PUBLIC", keyMode: { mode: "THRESHOLD", threshold: 2, trustees: 3 }, publicKey: electionPublicKey(election), closing: null, closingBlocked: null });
      // 로그인 없이 보는 공고: 선거 정의의 지문과 위원 키의 지문만 있고 이름은 없다
      assert.match(electionFingerprint, /^[0-9a-f]{64}$/);
      assert.deepEqual(holders.map((h: Record<string, unknown>) => Object.keys(h).sort()), [["index", "keyFingerprint"], ["index", "keyFingerprint"], ["index", "keyFingerprint"]]);
      assert.equal((await close(d)).status, 200);
      const board = ctx.box.boards.get(d.electionId)!;
      const head = board.entries.at(-1)!.chainHash;
      const pub = await ctx.call("GET", `${E(d)}/closing`);
      assert.equal(pub.status, 200);
      assert.deepEqual({ status: pub.body.status, entries: pub.body.closing.entries, head: pub.body.closing.head }, { status: "CLOSED", entries: 3, head });
      const mine = await ctx.call("GET", E(d), { token: d.trustees[2].token });
      assert.deepEqual(mine.body.closing, pub.body.closing, "위원이 받는 값은 공고와 같다");
      assert.deepEqual((await ctx.call("GET", `${E(d)}/admin`, { token: t })).body.closing, pub.body.closing);
      const logs = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "election.closing.record" } });
      assert.equal(logs.length, 1, "한 번만 적는다");
      assert.deepEqual(logs[0].detail, { entries: 3, head, issued: 3 });
      assert.equal(pub.body.closing.issued, 3, "공고에는 이 서비스가 발급한 투표권 수도 있다");

      // 투표함이 마감 뒤에 기록을 더 받았다면(있어서는 안 되는 일) 공고는 그대로이고, 개표는 받지 않는다
      const late = await obtainToken(ctx, election, (await ctx.login(sid(4))).token);
      assert.equal(late.res.status, 409);
      const copy = structuredClone(board);
      board.entries.pop();
      ctx.box.decrypt(d.electionId, secrets(d), [0, 1]);
      const short = await ctx.call("POST", `${E(d)}/tally`, { token: t });
      assert.equal(short.status, 502);
      assert.equal(short.body.code, "BOARD_MISMATCH");
      assert.deepEqual((await ctx.call("GET", `${E(d)}/closing`)).body.closing, pub.body.closing);
      ctx.box.boards.set(d.electionId, copy);
      ctx.box.decrypted.delete(d.electionId);
      ctx.box.decrypt(d.electionId, secrets(d), [0, 1]);
      assert.equal((await ctx.call("POST", `${E(d)}/tally`, { token: t })).status, 200);
      assert.equal((await ctx.call("GET", `/elections/nope/closing`)).status, 404);
    });

    it("빈 게시판의 마감 공고는 체인의 시작값이고, 문턱 방식에서는 그 값이 키 절차에 묶여 있다", async () => {
      const d = await draft();
      const election = await freezeThreshold(ctx, org, d);
      assert.equal((await close(d)).status, 200);
      const c = (await ctx.call("GET", `${E(d)}/closing`)).body.closing;
      assert.deepEqual({ entries: c.entries, head: c.head }, { entries: 0, head: genesisOf(election) });
    });

    it("위원 t−1 명으로는 개표하지 못하고, t 명이 모이면 개표한다", async () => {
      const { d, election } = await closed();
      assert.equal(decryptionsRequired(election), 2);
      assert.equal((await close(d)).status, 200);
      ctx.box.decrypt(d.electionId, secrets(d), [2]);
      const one = await ctx.call("GET", `${E(d)}/admin`, { token: t });
      assert.deepEqual(
        { required: one.body.decryptionsRequired, submitted: one.body.trustees.map((x: { decryptionSubmitted: boolean }) => x.decryptionSubmitted) },
        { required: 2, submitted: [false, false, true] },
      );
      const early = await ctx.call("POST", `${E(d)}/tally`, { token: t });
      assert.equal(early.status, 409);
      assert.equal(early.body.code, "TALLY_NOT_READY");
      assert.match(early.body.message, /2명/);

      ctx.box.decrypt(d.electionId, secrets(d), [0, 2]);
      const two = await ctx.call("GET", `${E(d)}/admin`, { token: t });
      assert.deepEqual(two.body.trustees.map((x: { decryptionSubmitted: boolean }) => x.decryptionSubmitted), [true, false, true]);
      const tally = await ctx.call("POST", `${E(d)}/tally`, { token: t });
      assert.equal(tally.status, 200, JSON.stringify(tally.body));
      const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { resourceId: d.electionId, action: "election.tally" } });
      assert.deepEqual((log.detail as { decryptedBy: number[] }).decryptedBy, [0, 2]);
      assert.equal((await ctx.call("POST", `${E(d)}/publish`, { token: t })).status, 200);
      const r = await ctx.call("GET", `${E(d)}/result`);
      assert.deepEqual({ counts: r.body.counts, ballots: r.body.ballots }, { counts: [[2, 1]], ballots: 3 });
    });

    it("조각을 낸 위원 번호를 바꿔 적은 결과는 받지 않는다", async () => {
      const { d } = await closed();
      assert.equal((await close(d)).status, 200);
      ctx.box.decrypt(d.electionId, secrets(d), [0, 1]);
      const board = ctx.box.boards.get(d.electionId)!;
      board.tally!.trustees = [0, 2];
      const r = await ctx.call("POST", `${E(d)}/tally`, { token: t });
      assert.equal(r.status, 422);
      assert.equal(r.body.code, "BOARD_INVALID");
      delete board.tally!.trustees;
      assert.equal((await ctx.call("POST", `${E(d)}/tally`, { token: t })).body.code, "BOARD_INVALID");
      board.tally!.trustees = [0, 1];
      assert.equal((await ctx.call("POST", `${E(d)}/tally`, { token: t })).status, 200);
    });

    it("개표 기준을 둔 선거: 기준을 넘긴 것을 확인해 줘야 복호화를 받고, 그 뒤 t 명으로 개표한다", async () => {
      const { d } = await closed({ rules: { revote: false, allowEarlyClose: true, quorum: { enabled: true, turnoutPct: 50 } } });
      assert.equal(ctx.box.registered.get(d.electionId)!.holdDecryptions, true);
      assert.equal((await close(d)).status, 200);
      assert.ok(ctx.box.held.has(d.electionId));
      const rel = await ctx.call("POST", `${E(d)}/tally/release`, { token: t });
      assert.equal(rel.status, 200, JSON.stringify(rel.body));
      assert.ok(!ctx.box.held.has(d.electionId));
      ctx.box.decrypt(d.electionId, secrets(d), [1, 2]);
      assert.equal((await ctx.call("POST", `${E(d)}/tally`, { token: t })).status, 200);
    });

    it("마감한 선거를 연장하면 마감 공고를 지우고, 다시 끝난 뒤에 새로 적는다", async () => {
      const d = await draft({ rules: { revote: false, quorum: { enabled: true, turnoutPct: 50 }, extension: { enabled: true, maxMinutes: 120 } } });
      const election = await freezeThreshold(ctx, org, d);
      const vote = async (n: number) => {
        const tk = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
        ctx.box.cast(d.electionId, tk.token, tk.signature!, [0]);
      };
      await vote(1);
      const was = (await stored(d)).closesAt;
      try {
        ctx.clock.set(new Date(was.getTime() + HOUR));
        const first = (await ctx.call("GET", `${E(d)}/closing`)).body.closing;
        assert.equal(first.entries, 1);
        const now = ctx.clock.now().getTime();
        const ext = await ctx.call("POST", `${E(d)}/extend`, { token: t, body: { closesAt: new Date(now + HOUR).toISOString(), reason: "투표율 미달" } });
        assert.equal(ext.status, 200, JSON.stringify(ext.body));
        assert.equal((await ctx.call("GET", `${E(d)}/closing`)).body.closing, null);
        await vote(2);
        ctx.clock.set(new Date(now + 2 * HOUR));
        const second = (await ctx.call("GET", `${E(d)}/closing`)).body.closing;
        assert.equal(second.entries, 2);
        assert.notEqual(second.head, first.head);
        assert.equal((await ctx.call("POST", `${E(d)}/tally/release`, { token: t })).status, 200);
        ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!), [0, 1]);
        assert.equal((await ctx.call("POST", `${E(d)}/tally`, { token: t })).status, 200);
      } finally {
        ctx.clock.set(new Date());
      }
    });
  });
});

describe("문턱 방식: 개표를 여러 요청에 나눠서 하기", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp({ env: { TALLY_BUDGET_MS: "0" } });
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  it("검증을 이어서 하고, 끝나면 t 명의 조각으로 결과를 저장한다", async () => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 3, threshold: 2, opensInMs: -HOUR, contests: YES_NO, rules: { revote: false, allowEarlyClose: true } });
    const election = await freezeThreshold(ctx, org, d);
    for (const n of [1, 2, 3]) {
      const tk = await obtainToken(ctx, election, (await ctx.login(sid(n))).token);
      ctx.box.cast(d.electionId, tk.token, tk.signature!, [n % 2]);
    }
    const tally = () => ctx.call("POST", `/elections/${d.electionId}/tally`, { token: org.orgAdmin.token });
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token })).status, 200);
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!), [1, 2]);
    for (let n = 1; n < 3; n++) {
      const r = await tally();
      assert.equal(r.status, 202);
      assert.deepEqual(r.body.verifying, { verified: n, total: 3 });
    }
    const done = await tally();
    assert.equal(done.status, 200, JSON.stringify(done.body));
    const row = await ctx.prisma.tallyResult.findUniqueOrThrow({ where: { electionId: d.electionId } });
    assert.deepEqual(row.counts, [[1, 2]]);
  });
});

describe("전원 방식은 그대로다", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  it("이 기능이 생기기 전에 만든 게시판과 선거 정보를 그대로 읽고 검증한다", () => {
    const text = readFileSync("test/fixtures/board-all-v1.json", "utf8");
    const board = JSON.parse(text) as BoardJson;
    assert.deepEqual(Object.keys(board.election).sort(), ["allowRevote", "contests", "id", "issuerKey", "title", "trustees"]);
    const ordered = orderedElectionJson(board.election);
    assert.deepEqual(Object.keys(ordered), ["id", "title", "contests", "issuerKey", "trustees", "allowRevote"]);
    assert.deepEqual(ordered, board.election);
    assert.equal("keygen" in ordered, false);
    const check = resumeBoardCheck(board, null, () => false);
    assert.ok(check.done);
    assert.deepEqual(check.done && check.counts, board.tally!.counts);
    // 전원 방식의 결과에 위원 번호가 붙어 있으면 받지 않는다
    assert.throws(() => resumeBoardCheck({ ...board, tally: { ...board.tally!, trustees: [0, 1] } }, null, () => false));
  });

  it("새로 만든 전원 방식 선거: 등록하는 선거 정보의 모양과 흐름이 예전과 같다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2, opensInMs: -HOUR, contests: YES_NO, rules: { revote: false, allowEarlyClose: true } });
    const E = `/elections/${d.electionId}`;
    assert.equal((await ctx.call("GET", `${E}/keygen`, { token: d.trustees[0].token })).body.keygen, null);
    assert.equal((await ctx.call("POST", `${E}/keygen/restart`, { token: org.orgAdmin.token })).body.code, "KEY_MODE_NOT_THRESHOLD");
    assert.equal((await ctx.call("POST", `${E}/keygen`, { token: d.trustees[0].token, body: { ceremony: "c-x", kind: "key", record: {} } })).body.code, "KEYGEN_NOT_STARTED");
    const election = await freeze(ctx, org, d);
    assert.deepEqual(Object.keys(election), ["id", "title", "contests", "issuerKey", "trustees", "allowRevote"]);
    assert.deepEqual(keyMode(election), { mode: "all", t: 2, n: 2 });
    const row = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.deepEqual({ keyMode: row.keyMode, keyThreshold: row.keyThreshold, keygen: row.keygen }, { keyMode: "ALL", keyThreshold: null, keygen: null });
    const detail = await ctx.call("GET", E, { token: d.trustees[0].token });
    assert.deepEqual(detail.body.keyMode, { mode: "ALL", threshold: null, trustees: 2 });
    assert.equal(detail.body.publicKey, row.encryptionPublicKey);
    assert.deepEqual(detail.body.me.trustee, { index: 0, keySubmitted: true });
    const tk = await obtainToken(ctx, election, (await ctx.login(sid(1))).token);
    ctx.box.cast(d.electionId, tk.token, tk.signature!, [1]);
    assert.equal((await ctx.call("POST", `${E}/close`, { token: org.orgAdmin.token })).status, 200);
    ctx.box.submitDecryption(d.electionId, 0);
    const early = await ctx.call("POST", `${E}/tally`, { token: org.orgAdmin.token });
    assert.equal(early.body.code, "TALLY_NOT_READY");
    assert.equal(early.body.message, "개표 위원 전원의 부분 복호화가 아직 모이지 않았습니다.");
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.equal(ctx.box.boards.get(d.electionId)!.tally!.trustees, undefined);
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: org.orgAdmin.token })).status, 200);
    const admin = await ctx.call("GET", `${E}/admin`, { token: org.orgAdmin.token });
    assert.deepEqual({ keyMode: admin.body.keyMode, keygen: admin.body.keygen, required: admin.body.decryptionsRequired }, { keyMode: { mode: "ALL", threshold: null, trustees: 2 }, keygen: null, required: 2 });
  });

  it("기명투표에는 키 방식이 없다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 0, ballotType: "OPEN", opensInMs: -HOUR, contests: YES_NO });
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/freeze`, { token: org.orgAdmin.token })).status, 200);
    const detail = await ctx.call("GET", `/elections/${d.electionId}`, { token: (await ctx.login(sid(1))).token });
    assert.deepEqual({ keyMode: detail.body.keyMode, publicKey: detail.body.publicKey, closing: detail.body.closing }, { keyMode: null, publicKey: null, closing: null });
  });
});
