import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { ed25519 } from "@noble/curves/ed25519.js";
import { checkToken, type ElectionJson, electionKey, issuerKey, token as blindToken, tokenMessage, trusteeKeygen, verifyBoard } from "gpyo-crypto";
import { HttpBoxClient, signedMessageV2, signRequestV2 } from "../src/box/box-client.js";
import { loadConfig } from "../src/common/config.js";
import { openIssuerSecret } from "../src/elections/issuer-key.js";
import { blindedFor, type Ctx, type Draft, freeze, obtainToken, type Org, setupDraft, setupOrg, sid, startApp, testEnv } from "./helpers.js";

const HOUR = 3_600_000;

describe("선거: 초안 → 확정 → 투표권 발급 → 개표 → 공표", () => {
  let ctx: Ctx;
  let org: Org;
  let d: Draft;
  let election: ElectionJson;
  const voters: { token: string; id: string }[] = [];
  const cast: { token: string; signature: string }[] = [];
  const E = () => `/elections/${d.electionId}`;

  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    // 선거인 8명(0001~0008). 0009 는 로그인은 되지만 명부에 없다.
    d = await setupDraft(ctx, org, { count: 8, rules: { revote: false, quorum: { enabled: true, turnoutPct: 50 }, allowEarlyClose: true } });
    for (let i = 1; i <= 9; i++) voters.push(await ctx.login(sid(i)));
  });
  after(() => ctx.close());

  it("초안은 고칠 수 있고, 잘못된 설정은 거부한다", async () => {
    const t = org.orgAdmin.token;
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { title: "제16대 G하우스장 선거 (수정)" } })).status, 200);
    const past = new Date(ctx.clock.now().getTime() - HOUR).toISOString();
    const r = await ctx.call("PATCH", E(), { token: t, body: { closesAt: past } });
    assert.equal(r.status, 400);
    assert.equal(r.body.code, "INVALID_WINDOW");
    // 기명투표는 이제 받는다(open-ballot.test.ts). 모르는 투표 방식과 잘못된 승인 설정·판정 기준은 거부한다.
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { ballotType: "PUBLIC" } })).status, 400);
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { approvalRules: { EXTEND: 9 } } })).body.code, "INVALID_APPROVAL_RULES");
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { approvalRules: { NOPE: 2 } } })).body.code, "INVALID_APPROVAL_RULES");
    assert.equal(
      (await ctx.call("PATCH", E(), { token: t, body: { contests: [{ title: "안건", type: "YES_NO", winRule: { kind: "COIN_TOSS" } }] } })).body.code,
      "INVALID_WIN_RULE",
    );
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { contests: [{ title: "순위", type: "RANKED" }] } })).status, 400);
    assert.equal((await ctx.call("PATCH", E(), { token: t, body: { contests: [{ title: "하나뿐", type: "SINGLE", options: [{ label: "a" }] }] } })).status, 400);
    // 선거인이 아닌 일반 사용자는 고칠 수 없다
    assert.equal((await ctx.call("PATCH", E(), { token: voters[0].token, body: { title: "x" } })).status, 403);
    const admin = await ctx.call("GET", `${E()}/admin`, { token: t });
    assert.equal(admin.body.title, "제16대 G하우스장 선거 (수정)");
    assert.deepEqual(admin.body.contests.map((c: { options: unknown[] }) => c.options.length), [3, 2]);
    assert.equal(admin.body.electorate, null);
    // 확정 전에는 투표함에 선거가 없다: 표 수는 null, 복호화는 아무도 내지 않았다
    assert.equal(admin.body.ballots, null);
    assert.deepEqual(
      admin.body.trustees.map((x: { index: number; userId: string; name: string; keySubmitted: boolean; decryptionSubmitted: boolean }) => x),
      d.trustees.map((x, index) => ({ index, userId: x.id, name: `위원${index}`, keySubmitted: false, decryptionSubmitted: false })),
    );
  });

  it("개표 위원의 키: 증명이 맞아야 받고, 전원이 내야 확정된다", async () => {
    const [t0, t1] = d.trustees;
    const k0 = trusteeKeygen(d.electionId, 0);
    // 위원이 아닌 사람
    const stranger = await ctx.call("POST", `${E()}/trustees/me/key`, { token: voters[0].token, body: k0.pub });
    assert.equal(stranger.status, 403);
    assert.equal(stranger.body.code, "NOT_TRUSTEE");
    // 다른 위원 번호로 만든 키, 다른 선거로 만든 키, 증명을 건드린 키
    const wrong = [
      trusteeKeygen(d.electionId, 1).pub,
      trusteeKeygen("another-election", 0).pub,
      { h: k0.pub.h, pok: { c: k0.pub.pok.c, z: k0.pub.pok.c } },
      { h: "00".repeat(32), pok: k0.pub.pok },
    ];
    for (const body of wrong) {
      const r = await ctx.call("POST", `${E()}/trustees/me/key`, { token: t0.token, body });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, "INVALID_KEY_PROOF");
    }
    assert.equal((await ctx.call("POST", `${E()}/trustees/me/key`, { token: t0.token, body: { h: "zz", pok: k0.pub.pok } })).body.code, "VALIDATION_FAILED");

    const mine = await ctx.call("GET", E(), { token: t0.token });
    assert.deepEqual(mine.body.me.trustee, { index: 0, keySubmitted: false });
    assert.equal(mine.body.election, null);

    assert.equal((await ctx.call("POST", `${E()}/trustees/me/key`, { token: t0.token, body: k0.pub })).status, 200);
    const early = await ctx.call("POST", `${E()}/freeze`, { token: org.orgAdmin.token });
    assert.equal(early.status, 409);
    assert.equal(early.body.code, "TRUSTEE_KEYS_MISSING");
    assert.equal(t1.x, undefined);
  });

  it("투표함 등록이 실패하면 확정은 통째로 취소된다", async () => {
    const k1 = trusteeKeygen(d.electionId, 1);
    assert.equal((await ctx.call("POST", `${E()}/trustees/me/key`, { token: d.trustees[1].token, body: k1.pub })).status, 200);
    ctx.box.failNextRegister = true;
    const r = await ctx.call("POST", `${E()}/freeze`, { token: org.orgAdmin.token });
    assert.equal(r.status, 502);
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.equal(e.status, "DRAFT");
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 0);
    assert.equal(await ctx.prisma.issuerKey.count(), 0);
  });

  it("확정: 명부 스냅숏, 발급 키 생성·암호화 보관, 투표함 등록", async () => {
    election = await freeze(ctx, org, d);
    const reg = ctx.box.registered.get(d.electionId)!;
    assert.equal(election.id, d.electionId);
    assert.deepEqual(election.contests, [
      { title: "하우스장", options: ["기호 1", "기호 2", "기권"] },
      { title: "회칙 개정", options: ["찬성", "반대"] },
    ]);
    assert.equal(election.allowRevote, false);
    assert.equal(election.trustees!.length, 2);
    electionKey(election); // 위원 키 증명이 모두 맞다

    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
    assert.equal(e.status, "FROZEN");
    assert.equal(reg.opensAt, e.opensAt.toISOString());
    assert.equal(reg.closesAt, e.closesAt.toISOString());
    assert.match(e.rosterHash!, /^[0-9a-f]{64}$/);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 8);

    // 비밀키는 암호문으로만 있고, KEK 로 풀면 공개키와 짝이 맞는다
    const stored = await ctx.prisma.issuerKey.findUniqueOrThrow({ where: { electionId: d.electionId } });
    assert.match(stored.enc, /^v1\.[\w-]+\.[\w-]+\.[\w-]+$/);
    const dSecret = openIssuerSecret(ctx.config.issuerKek, d.electionId, stored.enc);
    const pk = issuerKey(election);
    const probe = Uint8Array.from(Buffer.from(blindedFor(election), "hex"));
    assert.equal(blindToken.blindSign({ ...pk, d: dSecret }, probe).length, probe.length);
    const dump = JSON.stringify(await ctx.prisma.election.findMany()) + JSON.stringify(await ctx.prisma.auditLog.findMany({ select: { detail: true } }));
    assert.ok(!dump.includes(dSecret.toString(16)), "평문 비밀키는 DB 어디에도 없다");
    // 다른 KEK 나 다른 선거 id 로는 풀리지 않는다
    assert.throws(() => openIssuerSecret(new Uint8Array(32), d.electionId, stored.enc));
    assert.throws(() => openIssuerSecret(ctx.config.issuerKek, "other", stored.enc));
  });

  it("확정 뒤에는 설정·위원·키를 바꿀 수 없다", async () => {
    const t = org.orgAdmin.token;
    for (const r of [
      await ctx.call("PATCH", E(), { token: t, body: { title: "바꾸기" } }),
      await ctx.call("PUT", `${E()}/trustees`, { token: t, body: { userIds: [] } }),
      await ctx.call("POST", `${E()}/trustees/me/key`, { token: d.trustees[0].token, body: trusteeKeygen(d.electionId, 0).pub }),
      await ctx.call("POST", `${E()}/freeze`, { token: t }),
    ]) {
      assert.equal(r.status, 409);
      assert.equal(r.body.code, "ELECTION_NOT_DRAFT");
    }
  });

  it("선거 목록과 상세: 선거인·관리자에게만 보인다", async () => {
    const mine = await ctx.call("GET", "/elections", { token: voters[0].token });
    assert.equal(mine.body.length, 1);
    assert.deepEqual(
      { id: mine.body[0].id, status: mine.body[0].status, eligible: mine.body[0].eligible, tokenIssuedAt: mine.body[0].tokenIssuedAt },
      { id: d.electionId, status: "FROZEN", eligible: true, tokenIssuedAt: null },
    );
    assert.deepEqual({ trustee: mine.body[0].trustee, canManage: mine.body[0].canManage }, { trustee: false, canManage: false });
    assert.deepEqual((await ctx.call("GET", "/elections", { token: voters[8].token })).body, []);
    const adminList = await ctx.call("GET", "/elections", { token: org.orgAdmin.token });
    assert.equal(adminList.body.length, 1);
    assert.equal(adminList.body[0].eligible, false);
    assert.deepEqual({ trustee: adminList.body[0].trustee, canManage: adminList.body[0].canManage }, { trustee: false, canManage: true });
    // 개표 위원: 목록에 보이지만 관리 권한은 없고, 진행 현황은 볼 수 없다
    const trusteeList = await ctx.call("GET", "/elections", { token: d.trustees[0].token });
    assert.deepEqual(
      trusteeList.body.map((e: { id: string; eligible: boolean; trustee: boolean; canManage: boolean }) => [e.id, e.eligible, e.trustee, e.canManage]),
      [[d.electionId, false, true, false]],
    );
    assert.equal((await ctx.call("GET", `${E()}/admin`, { token: d.trustees[0].token })).status, 403);

    const detail = await ctx.call("GET", E(), { token: voters[0].token });
    assert.equal(detail.status, 200);
    assert.deepEqual(detail.body.election, election);
    assert.equal(detail.body.boxUrl, "https://box.example.test");
    assert.deepEqual(detail.body.me, { eligible: true, tokenIssuedAt: null, trustee: null, permissions: [] });
    const outsider = await ctx.call("GET", E(), { token: voters[8].token });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.body.code, "NOT_ELIGIBLE");
  });

  it("투표 시작 전에는 발급하지 않는다", async () => {
    const r = await ctx.call("POST", `${E()}/token`, { token: voters[0].token, body: { blinded: blindedFor(election) } });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "ELECTION_NOT_OPEN");
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { tokenIssuedAt: { not: null } } }), 0);
  });

  it("투표 중: 선거인은 가린 값에 서명을 받고, 벗긴 서명은 선거의 발급 키로 검증된다", async () => {
    ctx.clock.advance(2 * HOUR); // 시작 시각이 지났다
    assert.equal((await ctx.call("GET", E(), { token: voters[0].token })).body.status, "OPEN");

    const got = await obtainToken(ctx, election, voters[0].token);
    assert.equal(got.res.status, 200);
    assert.ok(got.signature);
    assert.ok(checkToken(election, got.token, got.signature));
    assert.ok(blindToken.verifySig(issuerKey(election), tokenMessage(election.id, got.token), Uint8Array.from(Buffer.from(got.signature, "hex"))));
    cast.push({ token: got.token, signature: got.signature });

    const entry = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(1) } } });
    assert.ok(entry.tokenIssuedAt);
    // 발급 시각은 날짜까지만 남는다(한국 시간 자정): 공개 게시판의 표 순서와 짝지을 수 있는 정밀한 시각은 적지 않는다
    assert.equal((entry.tokenIssuedAt.getTime() + 9 * HOUR) % (24 * HOUR), 0);
    assert.ok(ctx.clock.now().getTime() - entry.tokenIssuedAt.getTime() < 24 * HOUR);
    assert.equal(entry.userId, voters[0].id);
    const after = await ctx.call("GET", E(), { token: voters[0].token });
    assert.equal(after.body.me.tokenIssuedAt, entry.tokenIssuedAt.toISOString());

    // 가린 값·서명·토큰은 DB 어디에도 없다
    const sent = Buffer.from(got.res.body.blindSig, "hex").toString("hex");
    const tables = await ctx.prisma.$queryRaw<{ t: string }[]>`
      SELECT (SELECT string_agg(x::text, '') FROM "ElectorateEntry" x) || (SELECT string_agg(x::text, '') FROM "AuditLog" x) AS t`;
    for (const secret of [sent, got.token, got.signature]) assert.ok(!tables[0].t.includes(secret));
  });

  it("두 번째 요청은 409 TOKEN_ALREADY_ISSUED", async () => {
    const again = await obtainToken(ctx, election, voters[0].token);
    assert.equal(again.res.status, 409);
    assert.equal(again.res.body.code, "TOKEN_ALREADY_ISSUED");
  });

  it("동시에 여러 번 요청해도 정확히 한 번만 발급된다", async () => {
    const bodies = Array.from({ length: 24 }, () => blindedFor(election));
    const results = await Promise.all(bodies.map((blinded) => ctx.call("POST", `${E()}/token`, { token: voters[1].token, body: { blinded } })));
    const ok = results.filter((r) => r.status === 200);
    const dup = results.filter((r) => r.status === 409 && r.body.code === "TOKEN_ALREADY_ISSUED");
    assert.equal(ok.length, 1, `성공 ${ok.length}건: ${results.map((r) => r.status).join(",")}`);
    assert.equal(dup.length, 23);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId, tokenIssuedAt: { not: null } } }), 2);
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "token.issue", resourceId: d.electionId } }), 2);
  });

  it("선거인이 아니면 403, 가린 값의 길이가 틀리면 400 이고 발급 기록이 남지 않는다", async () => {
    const outsider = await ctx.call("POST", `${E()}/token`, { token: voters[8].token, body: { blinded: blindedFor(election) } });
    assert.equal(outsider.status, 403);
    assert.equal(outsider.body.code, "NOT_ELIGIBLE");
    assert.equal((await ctx.call("POST", `${E()}/token`, { body: { blinded: blindedFor(election) } })).status, 401);

    for (const blinded of ["ab".repeat(255), "ff".repeat(256)]) {
      const r = await ctx.call("POST", `${E()}/token`, { token: voters[2].token, body: { blinded } });
      assert.equal(r.status, 400);
      assert.equal(r.body.code, "INVALID_BLINDED");
    }
    const entry = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(3) } } });
    assert.equal(entry.tokenIssuedAt, null, "실패한 요청은 발급으로 기록되지 않는다");
  });

  it("발급 감사 로그에는 누가 받았는지도, 표와 이을 수 있는 값도 없다", async () => {
    const rows = await ctx.prisma.auditLog.findMany({ where: { action: { startsWith: "token.issue" }, resourceId: d.electionId } });
    for (const r of rows.filter((x) => x.action === "token.issue")) {
      assert.equal(r.actorId, null);
      assert.equal(r.detail, null);
    }
    const reasons = rows.filter((x) => x.action === "token.issue.denied").map((x) => (x.detail as { reason: string }).reason);
    assert.ok(reasons.includes("ALREADY_ISSUED") && reasons.includes("NOT_ELIGIBLE") && reasons.includes("NOT_OPEN"));
  });

  it("나머지 선거인이 투표권을 받고 투표함에 표를 낸다 (5명 발급, 4명 제출)", async () => {
    const second = await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(2) } } });
    assert.ok(second.tokenIssuedAt); // 동시 요청 시험에서 받은 사람: 응답을 버렸으므로 표를 내지 못한다
    for (const i of [2, 3, 4]) {
      const got = await obtainToken(ctx, election, voters[i].token);
      assert.equal(got.res.status, 200);
      cast.push({ token: got.token, signature: got.signature! });
    }
    const choices = [[0, 0], [0, 1], [1, 0], [2, 0]];
    cast.forEach((c, i) => ctx.box.cast(d.electionId, c.token, c.signature, choices[i]));
    const admin = await ctx.call("GET", `${E()}/admin`, { token: org.orgAdmin.token });
    assert.deepEqual(
      { status: admin.body.status, electorate: admin.body.electorate, issued: admin.body.issued, boxBallots: admin.body.boxBallots, ballots: admin.body.ballots },
      { status: "OPEN", electorate: 8, issued: 5, boxBallots: 4, ballots: 4 },
    );
    assert.deepEqual(admin.body.trustees.map((t: { keySubmitted: boolean }) => t.keySubmitted), [true, true]);
    assert.deepEqual(admin.body.trustees.map((t: { decryptionSubmitted: boolean }) => t.decryptionSubmitted), [false, false]);
  });

  it("투표 중에는 개표할 수 없고, 조기 종료는 권한과 규칙이 있어야 한다", async () => {
    const tally = await ctx.call("POST", `${E()}/tally`, { token: org.orgAdmin.token });
    assert.equal(tally.status, 409);
    assert.equal(tally.body.code, "ELECTION_NOT_CLOSED");
    assert.equal((await ctx.call("POST", `${E()}/close`, { token: voters[0].token })).status, 403);

    const closed = await ctx.call("POST", `${E()}/close`, { token: org.orgAdmin.token });
    assert.equal(closed.status, 200);
    assert.equal(closed.body.status, "CLOSED");
    const reg = ctx.box.registered.get(d.electionId)!;
    assert.equal(reg.closesAt, (await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).closesAt.toISOString());
    assert.deepEqual(reg.election, election, "투표함에 다시 보내는 선거 정보는 확정 때와 같다");
    assert.equal(JSON.stringify(reg.election), JSON.stringify(election), "키 순서까지 같다");
  });

  it("마감 뒤에는 발급하지 않는다", async () => {
    const late = await ctx.call("POST", `${E()}/token`, { token: voters[5].token, body: { blinded: blindedFor(election) } });
    assert.equal(late.status, 409);
    assert.equal(late.body.code, "ELECTION_NOT_OPEN");
  });

  it("개표: 위원의 복호화가 모이기 전, 게시판이 바뀐 경우, 정상", async () => {
    const t = org.orgAdmin.token;
    const notReady = await ctx.call("POST", `${E()}/tally`, { token: t });
    assert.equal(notReady.status, 409);
    assert.equal(notReady.body.code, "TALLY_NOT_READY");

    // 진행 현황은 어느 위원이 부분 복호화를 냈는지 투표함에서 읽어 보여 준다
    const decrypted = async () =>
      (await ctx.call("GET", `${E()}/admin`, { token: t })).body.trustees.map((x: { decryptionSubmitted: boolean }) => x.decryptionSubmitted);
    ctx.box.submitDecryption(d.electionId, 1);
    assert.deepEqual(await decrypted(), [false, true]);

    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.deepEqual(await decrypted(), [true, true]);
    assert.equal((await ctx.call("GET", `${E()}/admin`, { token: t })).body.boxStatus, "TALLIED");
    const good = structuredClone(ctx.box.boards.get(d.electionId)!);
    assert.deepEqual(verifyBoard(good), [[2, 1, 1], [3, 1]]);

    // 투표함이 득표를 바꿔 발표했다
    const lied = structuredClone(good);
    lied.tally!.counts = [[1, 2, 1], [3, 1]];
    ctx.box.boards.set(d.electionId, lied);
    const r1 = await ctx.call("POST", `${E()}/tally`, { token: t });
    assert.equal(r1.status, 422);
    assert.equal(r1.body.code, "BOARD_INVALID");

    // 투표함이 표 하나를 뺐다: 투표 중에 진행 현황을 보며 적어 둔 기록 수·체인 해시와 이어지지 않는다 (체인도 끊긴다)
    const dropped = structuredClone(good);
    dropped.entries.splice(1, 1);
    ctx.box.boards.set(d.electionId, dropped);
    assert.equal((await ctx.call("POST", `${E()}/tally`, { token: t })).body.code, "BOARD_REWRITTEN");

    // 투표함이 다른 발급 키를 쓴 선거로 바꿔치기했다
    const swapped = structuredClone(good);
    swapped.election.issuerKey = { n: swapped.election.issuerKey.n.replace(/.$/, (c) => (c === "1" ? "3" : "1")), e: swapped.election.issuerKey.e };
    ctx.box.boards.set(d.electionId, swapped);
    const r3 = await ctx.call("POST", `${E()}/tally`, { token: t });
    assert.equal(r3.status, 502);
    assert.equal(r3.body.code, "BOARD_MISMATCH");

    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } })).status, "FROZEN");
    assert.equal(await ctx.prisma.tallyResult.count(), 0);
    assert.equal(await ctx.prisma.auditLog.count({ where: { action: "election.tally.failed", resourceId: d.electionId } }), 3);

    ctx.box.boards.set(d.electionId, good);
    assert.equal((await ctx.call("POST", `${E()}/tally`, { token: voters[0].token })).status, 403);
    const ok = await ctx.call("POST", `${E()}/tally`, { token: t });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, "TALLIED");
    assert.equal((await ctx.call("POST", `${E()}/tally`, { token: t })).body.code, "ALREADY_TALLIED");
  });

  it("공표 전에는 결과가 보이지 않고, 공표 뒤에는 누구나 본다", async () => {
    assert.equal((await ctx.call("GET", `${E()}/result`)).status, 404);
    assert.equal((await ctx.call("POST", `${E()}/publish`, { token: voters[0].token })).status, 403);
    const pub = await ctx.call("POST", `${E()}/publish`, { token: org.orgAdmin.token });
    assert.equal(pub.status, 200);
    assert.equal((await ctx.call("POST", `${E()}/publish`, { token: org.orgAdmin.token })).status, 409);

    const r = await ctx.call("GET", `${E()}/result`);
    assert.equal(r.status, 200);
    assert.deepEqual(r.body.counts, [[2, 1, 1], [3, 1]]);
    assert.deepEqual({ electorate: r.body.electorate, issued: r.body.issued, ballots: r.body.ballots }, { electorate: 8, issued: 5, ballots: 4 });
    assert.equal(r.body.boardHeadHash, ctx.box.boards.get(d.electionId)!.entries.at(-1)!.chainHash);
    assert.deepEqual(r.body.outcome.quorum, { quorumPct: 50, quorumMet: true });
    assert.deepEqual(r.body.outcome.contests[0], { title: "하우스장", total: 4, leading: [0], tie: false, margin: 1 });
    assert.equal((await ctx.call("GET", E(), { token: voters[0].token })).body.status, "PUBLISHED");
    const stored = await ctx.prisma.tallyResult.findUniqueOrThrow({ where: { electionId: d.electionId } });
    assert.equal(Number(stored.errorRatePct), 12.5); // (발급 5 − 표 4) ÷ 선거인 8
  });

  it("감사 로그: 관리 행위가 모두 남고 체인이 이어진다", async () => {
    const admin = org.admin.token;
    const v = await ctx.call("GET", "/audit/verify", { token: admin });
    assert.equal(v.status, 200);
    assert.equal(v.body.ok, true);
    assert.equal(v.body.count, await ctx.prisma.auditLog.count());

    const page = await ctx.call("GET", `/audit?electionId=${d.electionId}&limit=500`, { token: org.orgAdmin.token });
    assert.equal(page.status, 200);
    const actions = new Set(page.body.items.map((x: { action: string }) => x.action));
    for (const a of ["election.create", "election.edit", "election.trustees.set", "election.trustee.key", "election.freeze", "election.close",
      "election.tally", "election.publish", "token.issue", "token.issue.denied", "election.edit.denied", "election.close.denied", "tally.run.denied"]) {
      assert.ok(actions.has(a), `감사 로그에 ${a} 가 없다`);
    }
    // 쪽 나눔: 앞 행의 해시가 다음 행의 prevHash
    const all = await ctx.call("GET", "/audit?limit=500", { token: admin });
    for (let i = 1; i < all.body.items.length; i++) assert.equal(all.body.items[i].prevHash, all.body.items[i - 1].hash);
    // 조직 관리자는 자기 선거의 기록만 볼 수 있다
    assert.equal((await ctx.call("GET", "/audit", { token: org.orgAdmin.token })).status, 403);
  });

  it("감사 로그는 DB 에서 고치거나 지울 수 없고, 억지로 고치면 검증에서 드러난다", async () => {
    const target = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "election.freeze" } });
    await assert.rejects(ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "action" = 'x' WHERE "seq" = ${target.seq}`, /append-only/);
    await assert.rejects(ctx.prisma.$executeRaw`DELETE FROM "AuditLog" WHERE "seq" = ${target.seq}`, /append-only/);
    await assert.rejects(ctx.prisma.$executeRawUnsafe(`TRUNCATE "AuditLog"`), /append-only/);
    await assert.rejects(ctx.prisma.$executeRawUnsafe(`TRUNCATE "AuditLog", "User" RESTART IDENTITY CASCADE`), /append-only/);

    // DB 관리자가 보호 장치를 끄고 한 줄을 고쳤다고 하자
    await ctx.prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" DISABLE TRIGGER "AuditLog_append_only"`);
    try {
      await ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "detail" = '{"electorate": 9}' WHERE "seq" = ${target.seq}`;
      const v = await ctx.call("GET", "/audit/verify", { token: org.admin.token });
      assert.equal(v.body.ok, false);
      assert.equal(v.body.brokenAtSeq, target.seq.toString());
      await ctx.prisma.$executeRaw`UPDATE "AuditLog" SET "detail" = ${JSON.stringify(target.detail)}::jsonb WHERE "seq" = ${target.seq}`;
      assert.equal((await ctx.call("GET", "/audit/verify", { token: org.admin.token })).body.ok, true);
    } finally {
      await ctx.prisma.$executeRawUnsafe(`ALTER TABLE "AuditLog" ENABLE TRIGGER "AuditLog_append_only"`);
    }
  });
});

describe("선거: 그 밖의 규칙", () => {
  let ctx: Ctx;
  let org: Org;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
  });
  after(() => ctx.close());

  it("분류 필터: 명단의 해당 분류만 선거인이 된다", async () => {
    const members = [
      { studentId: sid(1), name: "김지스트", category: "G" },
      { studentId: sid(2), name: "이지스트", category: "I" },
      { studentId: sid(3), name: "박지스트", category: "G" },
    ];
    const d = await setupDraft(ctx, org, { members, categoryFilter: "G", trustees: 2, opensInMs: -HOUR });
    const election = await freeze(ctx, org, d);
    const entries = await ctx.prisma.electorateEntry.findMany({ where: { electionId: d.electionId }, orderBy: { studentId: "asc" } });
    assert.deepEqual(entries.map((e) => e.studentId), [sid(1), sid(3)]);
    const g = await ctx.login(sid(1));
    const i = await ctx.login(sid(2));
    assert.equal((await obtainToken(ctx, election, g.token)).res.status, 200);
    assert.equal((await obtainToken(ctx, election, i.token)).res.status, 403);
  });

  it("확정 뒤 원본 명단을 바꿔도 선거인 명부는 그대로다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2 });
    await freeze(ctx, org, d);
    const v2 = await ctx.call("POST", `/groups/${d.groupId}/versions`, { token: org.orgAdmin.token, body: { rows: [{ studentId: sid(50), name: "새사람" }] } });
    assert.equal(v2.status, 201);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: d.electionId } }), 3);
  });

  it("조기 종료를 허용하지 않은 선거는 닫을 수 없다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2, opensInMs: -HOUR });
    await freeze(ctx, org, d);
    const r = await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, "EARLY_CLOSE_NOT_ALLOWED");
  });

  it("종료 시각이 지나면 저절로 CLOSED 가 되고 발급이 멈춘다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2, opensInMs: -HOUR, durationMs: 2 * HOUR });
    const election = await freeze(ctx, org, d);
    const u = await ctx.login(sid(1));
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}`, { token: u.token })).body.status, "OPEN");
    ctx.clock.advance(HOUR + 1000);
    try {
      assert.equal((await ctx.call("GET", `/elections/${d.electionId}`, { token: u.token })).body.status, "CLOSED");
      const r = await obtainToken(ctx, election, u.token);
      assert.equal(r.res.status, 409);
      assert.equal(r.res.body.code, "ELECTION_NOT_OPEN");
    } finally {
      ctx.clock.advance(-HOUR - 1000);
    }
  });

  it("재투표를 켠 선거: 마지막 표만 집계된다", async () => {
    const d = await setupDraft(ctx, org, { count: 3, trustees: 3, opensInMs: -HOUR, rules: { revote: true, allowEarlyClose: true }, contests: [{ title: "안건", type: "YES_NO" }] });
    const election = await freeze(ctx, org, d);
    assert.equal(election.allowRevote, true);
    const tokens = [];
    for (const n of [1, 2, 3]) tokens.push(await obtainToken(ctx, election, (await ctx.login(sid(n))).token));
    ctx.box.cast(d.electionId, tokens[0].token, tokens[0].signature!, [0]);
    ctx.box.cast(d.electionId, tokens[1].token, tokens[1].signature!, [0]);
    ctx.box.cast(d.electionId, tokens[0].token, tokens[0].signature!, [1], 1); // 표 수정
    ctx.box.cast(d.electionId, tokens[2].token, tokens[2].signature!, [1]);
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/close`, { token: org.orgAdmin.token })).status, 200);
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/tally`, { token: org.orgAdmin.token })).status, 200);
    assert.equal((await ctx.call("POST", `/elections/${d.electionId}/publish`, { token: org.orgAdmin.token })).status, 200);
    const r = await ctx.call("GET", `/elections/${d.electionId}/result`);
    assert.deepEqual(r.body.counts, [[1, 2]]);
    assert.equal(r.body.ballots, 3);
  });

  it("다른 조직의 명단으로는 선거를 만들 수 없다", async () => {
    const other = await ctx.call("POST", "/orgs", { token: org.admin.token, body: { slug: "council", name: "총학생회" } });
    const d = await setupDraft(ctx, org, { count: 3, trustees: 2 });
    await ctx.call("POST", "/grants", { token: org.admin.token, body: { userId: org.orgAdmin.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: other.body.id } });
    const r = await ctx.call("POST", `/orgs/${other.body.id}/elections`, {
      token: org.orgAdmin.token,
      body: {
        title: "남의 명단", opensAt: new Date(Date.now() + HOUR).toISOString(), closesAt: new Date(Date.now() + 2 * HOUR).toISOString(),
        contests: [{ title: "안건", type: "YES_NO" }], rules: {}, groupVersionId: d.versionId, turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET",
      },
    });
    assert.equal(r.status, 404);
  });
});

describe("투표함 호출 서명 v2 (BOX_ID 를 넣었을 때)", () => {
  // gpyo-box 와 함께 쓰는 시험 벡터: 비밀키는 0x01 을 32번, aud 는 https://box.gpyo.test, 시각은 1798761600000
  const key = new Uint8Array(32).fill(1);
  const aud = "https://box.gpyo.test";

  it("받는 곳·메서드와 경로·시각·순번 다섯 줄 뒤에 본문을 붙여 서명한다 (투표함과 같은 시험 벡터)", () => {
    assert.equal(Buffer.from(ed25519.getPublicKey(key)).toString("hex"), "8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c");
    assert.equal(
      signRequestV2(key, aud, "POST", "/internal/elections/abc/seal", "1798761600000", "7", ""),
      "58b176389e74f17e68bcdde2a18724c049515329f1925ca4f592b162ae3ddb9fbec6a0b0f3fec3e0431bf2126e0545ff0521be03523a92bfb37e817c45ccda04",
    );
    assert.equal(
      signRequestV2(key, aud, "PUT", "/internal/elections/abc", "1798761600000", "8", '{"a":1}'),
      "cda90029403dbf068bf03017470c1211f545dfa0e0ec0da6b01acc38283817139e14395b175223087032e88845a2d63749b1303fe53a06e4979895d3758b6709",
    );
    assert.equal(Buffer.from(signedMessageV2(aud, "post", "/internal/elections/abc/seal", "1798761600000", "7", "")).length, 89);
  });

  it("보낼 때마다 순번이 늘고, 순번이 뒤처졌다는 답을 받으면 더 큰 순번으로 새로 서명해 다시 보낸다", async () => {
    const seen: { url: string; ts: string; seq: string; sig: string; raw: Buffer }[] = [];
    let stale = 1;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ url: req.url!, ts: String(req.headers["x-gpyo-timestamp"] ?? ""), seq: String(req.headers["x-gpyo-seq"] ?? ""), sig: String(req.headers["x-gpyo-signature"] ?? ""), raw: Buffer.concat(chunks) });
        res.setHeader("content-type", "application/json");
        if (req.url!.endsWith("/seal") && stale-- > 0) {
          // 다른 인스턴스가 훨씬 큰 순번을 먼저 썼다
          res.statusCode = 409;
          res.setHeader("x-gpyo-seq", "9000000000000000");
          res.end(JSON.stringify({ code: "STALE_SEQUENCE", message: "순번이 뒤처졌습니다." }));
        } else res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const config = loadConfig(testEnv({ BOX_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`, BOX_ID: aud }));
      const client = new HttpBoxClient(config);
      const pub = ed25519.getPublicKey(config.boxSigningKey);
      const body = { election: { id: "e1", title: "t", contests: [], issuerKey: { n: "1", e: "3" }, trustees: [], allowRevote: false }, opensAt: "2027-01-01T00:00:00.000Z", closesAt: "2027-01-02T00:00:00.000Z" };
      await client.registerElection("e1", body);
      await client.registerElection("e1", body);
      await client.seal("e1");
      await client.getHead("e1").catch(() => null);

      const verify = (s: (typeof seen)[number], method: string) =>
        ed25519.verify(Buffer.from(s.sig, "hex"), Buffer.concat([Buffer.from(`gpyo-internal/v2\n${aud}\n${method} ${s.url}\n${s.ts}\n${s.seq}\n`), s.raw]), pub);
      const [put1, put2, seal1, seal2, get] = seen;
      assert.ok(verify(put1, "PUT") && verify(put2, "PUT") && verify(seal1, "POST") && verify(seal2, "POST"));
      assert.match(put1.ts, /^[1-9][0-9]{12,13}$/);
      assert.ok(Math.abs(Number(put1.ts) - Date.now()) < 60_000);
      // 같은 내용의 요청도 서명이 다르다: 가로챈 요청을 그대로 다시 보낼 수 없다
      assert.ok(Number(put2.seq) > Number(put1.seq));
      assert.notEqual(put2.sig, put1.sig);
      // 다른 투표함(aud 가 다른 곳)에서는 같은 서명이 맞지 않는다
      assert.ok(!ed25519.verify(Buffer.from(put1.sig, "hex"), Buffer.concat([Buffer.from(`gpyo-internal/v2\nhttps://staging.gpyo.test\nPUT ${put1.url}\n${put1.ts}\n${put1.seq}\n`), put1.raw]), pub));
      // 순번이 뒤처졌다는 답: 알려 준 값보다 큰 순번으로 새로 서명해 한 번 더 보냈다
      assert.equal(seal2.seq, "9000000000000001");
      assert.notEqual(seal2.sig, seal1.sig);
      // 공개 경로에는 서명 헤더를 붙이지 않는다
      assert.deepEqual([get.sig, get.ts, get.seq], ["", "", ""]);
      await assert.rejects(async () => loadConfig(testEnv({ BOX_ID: "bad id" })), /BOX_ID/);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

describe("투표함 호출 서명 (HttpBoxClient)", () => {
  it("PUT /internal/elections/:id 를 `<메서드> <경로>\\n<본문>` 에 대한 Ed25519 서명과 함께 보낸다", async () => {
    const seen: { method: string; url: string; sig: string; raw: Buffer }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        seen.push({ method: req.method!, url: req.url!, sig: String(req.headers["x-gpyo-signature"] ?? ""), raw: Buffer.concat(chunks) });
        res.setHeader("content-type", "application/json");
        // 게시판은 쪽으로 나눠 준다: 기록 두 줄, 이어서 한 줄
        if (req.url!.includes("/elections/gap/board")) res.end(JSON.stringify({ format: "gpyo-board/v1", election: { id: "gap" }, entries: [{ token: "a" }], tally: null, page: { from: 0, next: 5, count: 9, chainHash: "ab" } }));
        else if (req.url!.endsWith("/board?from=0")) res.end(JSON.stringify({ format: "gpyo-board/v1", election: { id: "e1" }, entries: [{ token: "a" }, { token: "b" }], tally: null, page: { from: 0, next: 2, count: 3, chainHash: "ab" } }));
        else if (req.url!.endsWith("/board?from=2")) res.end(JSON.stringify({ format: "gpyo-board/v1", election: { id: "e1" }, entries: [{ token: "c" }], tally: { counts: [[3]] }, page: { from: 2, next: null, count: 3, chainHash: "ab" } }));
        else if (req.method === "GET") res.end(JSON.stringify({ status: "OPEN", head: { count: 3, chainHash: "ab" }, decryptions: { submitted: [1], required: 2 } }));
        else res.end("{}");
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const config = loadConfig(testEnv({ BOX_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }));
      const client = new HttpBoxClient(config);
      const election = { id: "e1", title: "한글 제목", contests: [], issuerKey: { n: "1", e: "3" }, trustees: [], allowRevote: false };
      await client.registerElection("e1", { election, opensAt: "2027-01-01T00:00:00.000Z", closesAt: "2027-01-02T00:00:00.000Z" });
      assert.deepEqual(await client.getHead("e1"), { status: "OPEN", count: 3, chainHash: "ab", decryptions: { submitted: [1], required: 2 } });
      const board = await client.getBoard("e1");
      assert.deepEqual(board.entries.map((en) => en.token), ["a", "b", "c"], "쪽을 이어 붙인다");
      assert.deepEqual(board.tally, { counts: [[3]] }, "개표 결과는 마지막 쪽의 것");
      await assert.rejects(client.getBoard("gap"), /투표함/, "다음 쪽의 시작이 받은 기록 수와 맞지 않으면 받지 않는다");

      const put = seen[0];
      assert.equal(put.method, "PUT");
      assert.equal(put.url, "/internal/elections/e1");
      assert.match(put.sig, /^[0-9a-f]{128}$/);
      const message = Buffer.concat([Buffer.from("PUT /internal/elections/e1\n"), put.raw]);
      const pub = ed25519.getPublicKey(config.boxSigningKey);
      assert.ok(ed25519.verify(Buffer.from(put.sig, "hex"), message, pub));
      assert.ok(!ed25519.verify(Buffer.from(put.sig, "hex"), Buffer.concat([message, Buffer.from(" ")]), pub));
      assert.equal(JSON.parse(put.raw.toString("utf8")).election.title, "한글 제목");
      // 공개 경로를 읽을 때는 서명을 붙이지 않는다
      assert.deepEqual(seen.slice(1).map((s) => [s.method, s.url, s.sig]), [
        ["GET", "/v1/elections/e1", ""], ["GET", "/v1/elections/e1/board?from=0", ""], ["GET", "/v1/elections/e1/board?from=2", ""],
        ["GET", "/v1/elections/gap/board?from=0", ""],
      ]);
    } finally {
      server.close();
    }
  });
});
