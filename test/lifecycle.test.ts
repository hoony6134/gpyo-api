import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ElectionJson } from "gpyo-crypto";
import { type Ctx, type Draft, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const QUORUM = { enabled: true, turnoutPct: 50 };

describe("연장·개표 기준·종결", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  /** 투표 중인 선거(선거인 4명, 10시간). 반환한 vote(n) 은 n번째 선거인이 투표권을 받고 표를 낸다. */
  const open = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { count: 4, trustees: 2, opensInMs: -HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    const E = `/elections/${d.electionId}`;
    const vote = async (n: number, choices = [0, 0]) => {
      const u = await ctx.login(sid(n));
      const tk = await obtainToken(ctx, election, u.token);
      assert.equal(tk.res.status, 200);
      ctx.box.cast(d.electionId, tk.token, tk.signature!, choices);
      return u;
    };
    return { d, election, E, vote };
  };
  const closesAt = async (id: string) => (await ctx.prisma.election.findUniqueOrThrow({ where: { id } })).closesAt;
  const audits = (electionId: string, action: string) =>
    ctx.prisma.auditLog.findMany({ where: { resourceId: electionId, action }, orderBy: { seq: "asc" } });
  const finishTally = (d: Draft, election: ElectionJson) => {
    void election;
    ctx.box.decrypt(d.electionId, d.trustees.map((x) => x.x!));
  };

  it("연장: 허용한 선거에서 개표 기준에 못 미쳤을 때만, 종료 시각이 늦춰지고 투표함에도 전해진다", async () => {
    const { d, E, vote } = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true, max: 2 } }, turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10 });
    const was = await closesAt(d.electionId);
    const later = (h: number) => new Date(was.getTime() + h * HOUR).toISOString();
    const voter = await vote(1);

    assert.equal((await ctx.call("POST", `${E}/extend`, { token: voter.token, body: { closesAt: later(2), reason: "투표율 미달" } })).status, 403);
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: later(2) } })).status, 400);
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: later(-1), reason: "x" } })).body.code, "INVALID_EXTENSION");
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: was.toISOString(), reason: "x" } })).body.code, "INVALID_EXTENSION");
    // 본 투표 기간(11시간)보다 길게는 늘릴 수 없다
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: later(12), reason: "x" } })).body.code, "EXTENSION_TOO_LONG");
    assert.equal((await closesAt(d.electionId)).getTime(), was.getTime());

    const r = await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: later(2), reason: "  투표율이 기준에 못 미쳤어요  " } });
    assert.equal(r.status, 200);
    assert.deepEqual({ status: r.body.status, action: r.body.action, closesAt: r.body.closesAt, round: r.body.round }, { status: "OPEN", action: null, closesAt: later(2), round: 1 });
    assert.equal((await closesAt(d.electionId)).toISOString(), later(2));
    assert.equal(ctx.box.registered.get(d.electionId)!.closesAt, later(2));

    // 유권자가 보는 화면: 종료 시각이 바뀌고 연장 이력이 함께 온다
    const detail = await ctx.call("GET", E, { token: voter.token });
    assert.equal(detail.body.closesAt, later(2));
    assert.deepEqual(detail.body.extensions.map((x: { round: number; previousClosesAt: string; closesAt: string; reason: string }) => [x.round, x.previousClosesAt, x.closesAt, x.reason]),
      [[1, was.toISOString(), later(2), "투표율이 기준에 못 미쳤어요"]]);
    const turnout = await ctx.call("GET", `${E}/turnout`);
    assert.deepEqual({ closesAt: turnout.body.closesAt, extensions: turnout.body.extensions }, { closesAt: later(2), extensions: 1 });
    assert.equal((await ctx.call("GET", "/elections", { token: voter.token })).body.find((x: { id: string }) => x.id === d.electionId).closesAt, later(2));

    const log = await audits(d.electionId, "election.extend");
    assert.equal(log.length, 1);
    assert.equal(log[0].actorId, org.orgAdmin.id);
    assert.deepEqual(log[0].detail, { round: 1, previousClosesAt: was.toISOString(), closesAt: later(2), electorate: 4, issued: 1, actionId: null });

    // 원래 종료 시각이 지나도 계속 투표할 수 있다
    ctx.clock.set(new Date(was.getTime() + HOUR));
    assert.equal((await ctx.call("GET", E, { token: voter.token })).body.status, "OPEN");
    await vote(2);

    // 이제 2/4 = 50% 로 기준을 채웠다: 더는 연장할 수 없다
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: later(3), reason: "x" } })).body.code, "QUORUM_MET");
    ctx.clock.set(new Date());
  });

  it("연장: 꺼 둔 선거, 개표 기준이 없는 선거, 횟수를 넘긴 연장은 거부한다", async () => {
    const off = await open({ rules: { revote: false, quorum: QUORUM } });
    const at = (base: Date, h: number) => new Date(base.getTime() + h * HOUR).toISOString();
    assert.equal((await ctx.call("POST", `${off.E}/extend`, { token: t, body: { closesAt: at(await closesAt(off.d.electionId), 1), reason: "x" } })).body.code, "EXTENSION_NOT_ALLOWED");

    const noQuorum = await open({ rules: { revote: false, extension: { enabled: true } } });
    assert.equal((await ctx.call("POST", `${noQuorum.E}/extend`, { token: t, body: { closesAt: at(await closesAt(noQuorum.d.electionId), 1), reason: "x" } })).body.code, "EXTENSION_NEEDS_QUORUM");

    // 한 번에 60분까지, 한 번만
    const once = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true, max: 1, maxMinutes: 60 } } });
    const was = await closesAt(once.d.electionId);
    assert.equal((await ctx.call("POST", `${once.E}/extend`, { token: t, body: { closesAt: at(was, 2), reason: "x" } })).body.code, "EXTENSION_TOO_LONG");
    assert.equal((await ctx.call("POST", `${once.E}/extend`, { token: t, body: { closesAt: at(was, 1), reason: "x" } })).status, 200);
    assert.equal((await ctx.call("POST", `${once.E}/extend`, { token: t, body: { closesAt: at(was, 1.5), reason: "x" } })).body.code, "EXTENSION_LIMIT");

    // 초안에서는 연장할 수 없다
    const draft = await setupDraft(ctx, org, { rules: { revote: false, quorum: QUORUM, extension: { enabled: true } } });
    assert.equal((await ctx.call("POST", `/elections/${draft.electionId}/extend`, { token: t, body: { closesAt: at(new Date(), 100), reason: "x" } })).body.code, "ELECTION_NOT_OPEN");
  });

  it("마감 뒤에도 개표 전이면 연장해 다시 열 수 있고, 길이는 지금부터 잰다", async () => {
    const { d, E, vote } = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true, maxMinutes: 120 } } });
    const was = await closesAt(d.electionId);
    ctx.clock.set(new Date(was.getTime() + 5 * HOUR));
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.status, "CLOSED");
    const now = ctx.clock.now().getTime();
    assert.equal((await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: new Date(now + 3 * HOUR).toISOString(), reason: "x" } })).body.code, "EXTENSION_TOO_LONG");
    const ok = await ctx.call("POST", `${E}/extend`, { token: t, body: { closesAt: new Date(now + 2 * HOUR - 60_000).toISOString(), reason: "투표율 미달" } });
    assert.equal(ok.status, 200);
    assert.equal(ok.body.status, "OPEN");
    await vote(1);
    ctx.clock.set(new Date());
  });

  it("개표 기준에 못 미치면 API 가 개표를 받지 않고, 투표함도 복호화를 받지 않는다", async () => {
    const { d, election, E, vote } = await open({ rules: { revote: false, quorum: QUORUM } });
    // 확정할 때 투표함에 복호화를 막아 두라고 알렸다
    assert.equal(ctx.box.registered.get(d.electionId)!.holdDecryptions, true);
    assert.ok(ctx.box.held.has(d.electionId));
    await vote(1);
    assert.equal((await ctx.call("POST", `${E}/tally/release`, { token: t })).body.code, "ELECTION_NOT_CLOSED");
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));

    const admin = await ctx.call("GET", `${E}/admin`, { token: t });
    assert.deepEqual({ quorumPct: admin.body.quorumPct, quorumMet: admin.body.quorumMet, released: admin.body.tallyReleasedAt }, { quorumPct: 50, quorumMet: false, released: null });

    const rel = await ctx.call("POST", `${E}/tally/release`, { token: t });
    assert.equal(rel.status, 422);
    assert.equal(rel.body.code, "QUORUM_NOT_MET");
    assert.ok(ctx.box.held.has(d.electionId));
    assert.deepEqual(ctx.box.released, []);
    // 위원들이 (투표함의 잘못으로) 복호화를 냈더라도 결과로 저장하지 않는다
    finishTally(d, election);
    const tally = await ctx.call("POST", `${E}/tally`, { token: t });
    assert.equal(tally.status, 422);
    assert.equal(tally.body.code, "QUORUM_NOT_MET");
    assert.equal(await ctx.prisma.tallyResult.count({ where: { electionId: d.electionId } }), 0);
    assert.equal((await ctx.call("GET", `${E}/result`)).status, 404);

    // 미개표 종결: 사유가 있어야 하고, 투표함을 닫고, 공고에는 투표율과 사유만 나간다
    assert.equal((await ctx.call("POST", `${E}/close-unopened`, { token: t, body: {} })).status, 400);
    const stranger = await ctx.login(sid(700));
    assert.equal((await ctx.call("POST", `${E}/close-unopened`, { token: stranger.token, body: { reason: "x" } })).status, 403);
    const end = await ctx.call("POST", `${E}/close-unopened`, { token: t, body: { reason: "투표율이 개표 기준에 못 미쳤습니다." } });
    assert.equal(end.status, 200);
    assert.deepEqual({ status: end.body.status, action: end.body.action }, { status: "CLOSED_UNOPENED", action: null });
    assert.deepEqual(ctx.box.sealed, [d.electionId]);
    const result = await ctx.call("GET", `${E}/result`);
    assert.equal(result.status, 200);
    assert.deepEqual(
      { status: result.body.status, counts: result.body.counts, electorate: result.body.electorate, issued: result.body.issued, reason: result.body.endedReason, quorum: result.body.outcome.quorum },
      { status: "CLOSED_UNOPENED", counts: null, electorate: 4, issued: 1, reason: "투표율이 개표 기준에 못 미쳤습니다.", quorum: { quorumPct: 50, quorumMet: false } },
    );
    assert.deepEqual((await audits(d.electionId, "election.close_unopened"))[0].detail, { electorate: 4, issued: 1, quorumPct: 50, quorumMet: false, actionId: null });
    // 끝난 선거는 개표도, 연장도, 또 종결도 할 수 없다
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).body.code, "ELECTION_NOT_CLOSED");
    assert.equal((await ctx.call("POST", `${E}/close-unopened`, { token: t, body: { reason: "x" } })).body.code, "ELECTION_NOT_CLOSED");
    assert.equal((await ctx.call("GET", E, { token: (await ctx.login(sid(1))).token })).body.status, "CLOSED_UNOPENED");
    ctx.clock.set(new Date());
  });

  it("개표 기준을 채우면 확인을 거쳐 투표함을 열고, 결과에 당선·가결 판정이 실린다", async () => {
    const { d, election, E, vote } = await open({
      rules: { revote: false, quorum: QUORUM, abstain: true },
      contests: [
        { title: "하우스장", type: "SINGLE", options: [{ label: "기호 1", number: 1 }, { label: "기호 2", number: 2 }, { label: "기권" }] },
        { title: "회칙 개정", type: "YES_NO", winRule: { kind: "TWO_THIRDS_VALID" } },
        { title: "단독 후보 신임", type: "YES_NO", options: [{ label: "찬성" }, { label: "반대" }, { label: "기권" }], winRule: { kind: "MAJORITY_CAST", subject: "CANDIDATE" } },
      ],
    });
    await vote(1, [0, 0, 0]);
    await vote(2, [1, 0, 0]);
    await vote(3, [2, 1, 2]);
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));

    // 개표 위원도 확인을 부를 수 있다. 아무나는 안 된다.
    assert.equal((await ctx.call("POST", `${E}/tally/release`, { token: (await ctx.login(sid(1))).token })).status, 403);
    const rel = await ctx.call("POST", `${E}/tally/release`, { token: d.trustees[0].token });
    assert.equal(rel.status, 200);
    assert.deepEqual(rel.body, { id: d.electionId, status: "CLOSED", released: true });
    assert.ok(!ctx.box.held.has(d.electionId));
    assert.equal((await ctx.call("POST", `${E}/tally/release`, { token: t })).status, 200);
    assert.equal(ctx.box.released.filter((x) => x === d.electionId).length, 1, "투표함은 한 번만 부른다");
    assert.deepEqual((await audits(d.electionId, "election.tally.release"))[0].detail, { electorate: 4, issued: 3, quorumPct: 50, turnoutPct: 75 });

    finishTally(d, election);
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).status, 200);
    // 공표 전에는 공표 권한자만 결과를 본다
    assert.equal((await ctx.call("GET", `${E}/tally`, { token: (await ctx.login(sid(1))).token })).status, 403);
    const stored = await ctx.call("GET", `${E}/tally`, { token: t });
    assert.equal(stored.status, 200);
    assert.deepEqual(stored.body.counts, [[1, 1, 1], [2, 1], [2, 0, 1]]);
    const [a, b, c] = stored.body.outcome.decisions;
    assert.deepEqual({ rule: a.rule, result: a.result, winner: a.winner, leading: a.leading, valid: a.valid, abstain: a.abstain },
      { rule: "PLURALITY", result: "TIE", winner: null, leading: [0, 1], valid: 2, abstain: 1 });
    assert.deepEqual({ rule: b.rule, result: b.result, winner: b.winner, needed: b.needed, votes: b.votes }, { rule: "TWO_THIRDS_VALID", result: "PASSED", winner: 0, needed: 2, votes: 2 });
    assert.deepEqual({ rule: c.rule, subject: c.subject, result: c.result, denominator: c.denominator, needed: c.needed }, { rule: "MAJORITY_CAST", subject: "CANDIDATE", result: "PASSED", denominator: 3, needed: 2 });

    assert.equal((await ctx.call("POST", `${E}/publish`, { token: t })).status, 200);
    const pub = await ctx.call("GET", `${E}/result`);
    assert.equal(pub.body.status, "PUBLISHED");
    assert.deepEqual(pub.body.outcome.decisions, stored.body.outcome.decisions);
    assert.deepEqual(pub.body.extensions, []);

    // 무효 처리: 공표한 득표를 내리고 사유만 남긴다
    assert.equal((await ctx.call("POST", `${E}/close-unopened`, { token: t, body: { reason: "x" } })).body.code, "ELECTION_NOT_CLOSED");
    const inv = await ctx.call("POST", `${E}/invalidate`, { token: t, body: { reason: "이의 인용: 선거 운동 규정 위반" } });
    assert.equal(inv.status, 200);
    assert.equal(inv.body.status, "INVALIDATED");
    const after = await ctx.call("GET", `${E}/result`);
    assert.deepEqual({ status: after.body.status, counts: after.body.counts, outcome: after.body.outcome, reason: after.body.endedReason },
      { status: "INVALIDATED", counts: null, outcome: null, reason: "이의 인용: 선거 운동 규정 위반" });
    assert.deepEqual((await audits(d.electionId, "election.invalidate"))[0].detail, { from: "PUBLISHED", actionId: null });
    assert.equal((await ctx.call("POST", `${E}/invalidate`, { token: t, body: { reason: "x" } })).body.code, "NOT_TALLIED");
    ctx.clock.set(new Date());
  });

  it("개표 기준이 없는 선거는 투표함을 막지 않고 예전처럼 개표한다", async () => {
    const { d, election, E, vote } = await open();
    assert.equal(ctx.box.registered.get(d.electionId)!.holdDecryptions, undefined);
    await vote(1);
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));
    assert.deepEqual((await ctx.call("POST", `${E}/tally/release`, { token: t })).body, { id: d.electionId, status: "CLOSED", released: true });
    assert.ok(!ctx.box.released.includes(d.electionId));
    finishTally(d, election);
    assert.equal((await ctx.call("POST", `${E}/tally`, { token: t })).status, 200);
    ctx.clock.set(new Date());
  });

  it("취소: 초안과 투표 전·투표 중인 선거를 사유와 함께 끝낸다", async () => {
    const draft = await setupDraft(ctx, org);
    const D = `/elections/${draft.electionId}`;
    assert.equal((await ctx.call("POST", `${D}/cancel`, { token: t, body: { reason: " " } })).status, 400);
    const c1 = await ctx.call("POST", `${D}/cancel`, { token: t, body: { reason: "잘못 만들었어요" } });
    assert.equal(c1.body.status, "CANCELLED");
    assert.ok(!ctx.box.sealed.includes(draft.electionId), "확정한 적 없는 선거는 투표함에 없다");
    assert.equal((await ctx.call("GET", `${D}/result`)).status, 404, "초안을 버린 것은 공고하지 않는다");
    assert.equal((await ctx.call("PATCH", D, { token: t, body: { title: "x" } })).body.code, "ELECTION_NOT_DRAFT");
    assert.equal((await ctx.call("POST", `${D}/freeze`, { token: t })).status, 409);
    const view = await ctx.call("GET", `${D}/admin`, { token: t });
    assert.deepEqual({ status: view.body.status, electorate: view.body.electorate, reason: view.body.endedReason }, { status: "CANCELLED", electorate: null, reason: "잘못 만들었어요" });

    const { d, election, E } = await open();
    const voter = await ctx.login(sid(1));
    const c2 = await ctx.call("POST", `${E}/cancel`, { token: t, body: { reason: "후보 등록 무효" } });
    assert.equal(c2.body.status, "CANCELLED");
    assert.ok(ctx.box.sealed.includes(d.electionId));
    assert.equal((await obtainToken(ctx, election, voter.token)).res.body.code, "ELECTION_NOT_OPEN");
    const result = await ctx.call("GET", `${E}/result`);
    assert.deepEqual({ status: result.body.status, counts: result.body.counts, reason: result.body.endedReason }, { status: "CANCELLED", counts: null, reason: "후보 등록 무효" });
    assert.deepEqual((await audits(d.electionId, "election.cancel"))[0].detail, { from: "OPEN", actionId: null });
    assert.equal((await ctx.call("POST", `${E}/cancel`, { token: t, body: { reason: "x" } })).body.code, "ELECTION_NOT_CANCELLABLE");

    // 끝난 선거는 취소가 아니라 미개표 종결로 정리한다
    const done = await open();
    ctx.clock.set(new Date((await closesAt(done.d.electionId)).getTime() + 1000));
    assert.equal((await ctx.call("POST", `${done.E}/cancel`, { token: t, body: { reason: "x" } })).body.code, "ELECTION_NOT_CANCELLABLE");
    ctx.clock.set(new Date());
  });

  it("참여 현황: 기본은 마감 뒤에만. 투표 중에는 voterList.whileOpen 을 켠 선거에서만 본다", async () => {
    const { d, E } = await open();
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: t })).body.code, "VOTER_LIST_AFTER_CLOSE");
    assert.equal((await ctx.call("POST", `${E}/participation/export`, { token: t, body: {} })).body.code, "VOTER_LIST_AFTER_CLOSE");
    assert.equal((await ctx.call("POST", `${E}/voter-list`, { token: t, body: { reason: "x" } })).body.code, "VOTER_LIST_AFTER_CLOSE");
    assert.equal((await audits(d.electionId, "participation.view")).length, 0);
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: t })).status, 200);
    ctx.clock.set(new Date());
    // whileOpen 을 false 로 적은 것도 기본과 같다
    const off = await open({ rules: { revote: false, voterList: { enabled: true, whileOpen: false } } });
    assert.equal((await ctx.call("GET", `${off.E}/participation`, { token: t })).body.code, "VOTER_LIST_AFTER_CLOSE");
  });

  it("참여 현황(whileOpen): 선거 관리자만, 투표가 시작된 뒤부터, 발급 시각 없이 나가고 볼 때마다 감사에 남는다", async () => {
    const d0 = await setupDraft(ctx, org, {
      members: [{ studentId: sid(1), name: "가" }, { studentId: sid(2), name: "나", category: "G" }, { studentId: sid(3), name: "다" }], trustees: 2, opensInMs: HOUR, durationMs: 10 * HOUR,
      rules: { revote: false, voterList: { whileOpen: true } },
    });
    const election = await freeze(ctx, org, d0);
    const E = `/elections/${d0.electionId}`;
    // 투표가 시작되기 전에는 볼 것이 없다
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: t })).body.code, "VOTER_LIST_NOT_YET");
    ctx.clock.set(new Date(Date.now() + 2 * HOUR));
    for (const n of [2, 1]) assert.equal((await obtainToken(ctx, election, (await ctx.login(sid(n))).token)).res.status, 200);

    // 참관인, 심사 담당, 개표 위원은 볼 수 없다
    const observer = await member(ctx, org, 710, "OBSERVER");
    const reviewer = await member(ctx, org, 711, "ELIGIBILITY_REVIEWER");
    for (const who of [observer, reviewer, d0.trustees[0]]) {
      assert.equal((await ctx.call("GET", `${E}/participation`, { token: who.token })).status, 403);
      assert.equal((await ctx.call("POST", `${E}/participation/export`, { token: who.token, body: {} })).status, 403);
    }
    assert.equal((await ctx.call("GET", `${E}/participation?filter=nope`, { token: t })).status, 400);

    const all = await ctx.call("GET", `${E}/participation`, { token: t });
    assert.equal(all.status, 200);
    assert.deepEqual(
      { basis: all.body.basis, counts: all.body.counts, total: all.body.total, accessUntil: all.body.accessUntil },
      { basis: "TOKEN_ISSUED", counts: { electorate: 3, done: 2, pending: 1 }, total: 3, accessUntil: null },
    );
    assert.deepEqual(all.body.rows, [
      { studentId: sid(1), name: "가", category: null, done: true, excluded: false },
      { studentId: sid(2), name: "나", category: "G", done: true, excluded: false },
      { studentId: sid(3), name: "다", category: null, done: false, excluded: false },
    ]);
    assert.ok(!JSON.stringify(all.body).includes("tokenIssuedAt"), "발급 시각은 나가지 않는다");
    const notYet = await ctx.call("GET", `${E}/participation?filter=pending`, { token: t });
    assert.deepEqual(notYet.body.rows.map((r: { studentId: string }) => r.studentId), [sid(3)]);
    assert.equal(notYet.body.counts.electorate, 3, "집계는 조건과 무관하다");
    const found = await ctx.call("GET", `${E}/participation?filter=done&q=${encodeURIComponent("나")}&limit=1`, { token: t });
    assert.deepEqual({ total: found.body.total, ids: found.body.rows.map((r: { studentId: string }) => r.studentId) }, { total: 1, ids: [sid(2)] });
    const paged = await ctx.call("GET", `${E}/participation?offset=1&limit=1`, { token: t });
    assert.deepEqual({ total: paged.body.total, ids: paged.body.rows.map((r: { studentId: string }) => r.studentId) }, { total: 3, ids: [sid(2)] });

    const out = await ctx.call("POST", `${E}/participation/export`, { token: t, body: { filter: "pending" } });
    assert.equal(out.status, 200);
    assert.deepEqual(out.body, { basis: "TOKEN_ISSUED", filter: "pending", rows: [{ studentId: sid(3), name: "다", category: null, done: false, excluded: false }] });

    // 감사 기록: 누가, 어떤 조건으로, 몇 명을 봤는지만. 이름과 학번은 없다
    const views = await audits(d0.electionId, "participation.view");
    assert.deepEqual(views.map((x) => [x.actorId, x.detail]), [
      [org.orgAdmin.id, { filter: "all", count: 3, offset: 0, limit: 50, searched: false }],
      [org.orgAdmin.id, { filter: "pending", count: 1, offset: 0, limit: 50, searched: false }],
      [org.orgAdmin.id, { filter: "done", count: 1, offset: 0, limit: 1, searched: true }],
      [org.orgAdmin.id, { filter: "all", count: 3, offset: 1, limit: 1, searched: false }],
    ]);
    const exports = await audits(d0.electionId, "participation.export");
    assert.deepEqual(exports.map((x) => [x.actorId, x.detail]), [[org.orgAdmin.id, { filter: "pending", count: 1 }]]);
    const logged = JSON.stringify([...views, ...exports].map((x) => x.detail));
    for (const secret of [sid(1), sid(2), sid(3), "가", "나", "다"]) assert.ok(!logged.includes(secret));

    // 마감한 뒤에도 볼 수 있다
    ctx.clock.set(new Date((await closesAt(d0.electionId)).getTime() + 1000));
    assert.equal((await ctx.call("GET", `${E}/participation`, { token: t })).status, 200);
    ctx.clock.set(new Date());

    // 투표가 끝난 뒤에만 보기로 한 선거: 열람, 내보내기, 열람 요청이 모두 막히고, 끝나면 열린다. 연장하면 다시 막힌다.
    const later = await open({ rules: { revote: false, quorum: QUORUM, extension: { enabled: true }, voterList: { enabled: true, whileOpen: false } } });
    const list = () => ctx.call("GET", `${later.E}/participation`, { token: t });
    assert.equal((await list()).status, 409);
    assert.equal((await list()).body.code, "VOTER_LIST_AFTER_CLOSE");
    assert.equal((await ctx.call("POST", `${later.E}/participation/export`, { token: t, body: {} })).body.code, "VOTER_LIST_AFTER_CLOSE");
    assert.equal((await ctx.call("POST", `${later.E}/voter-list`, { token: t, body: { reason: "x" } })).body.code, "VOTER_LIST_AFTER_CLOSE");
    const end = (await closesAt(later.d.electionId)).getTime();
    ctx.clock.set(new Date(end + 1000));
    assert.equal((await list()).status, 200);
    assert.equal((await ctx.call("POST", `${later.E}/participation/export`, { token: t, body: {} })).status, 200);
    const ext = await ctx.call("POST", `${later.E}/extend`, { token: t, body: { closesAt: new Date(end + HOUR).toISOString(), reason: "투표율 미달" } });
    assert.equal(ext.body.status, "OPEN");
    assert.equal((await list()).body.code, "VOTER_LIST_AFTER_CLOSE");
    ctx.clock.set(new Date());

    // 꺼 둔 선거
    const off = await open({ rules: { revote: false, voterList: { enabled: false } } });
    assert.equal((await ctx.call("GET", `${off.E}/participation`, { token: t })).body.code, "VOTER_LIST_DISABLED");
    assert.equal((await ctx.call("POST", `${off.E}/voter-list`, { token: t, body: { reason: "x" } })).body.code, "VOTER_LIST_DISABLED");
  });

  it("확정 뒤 선거인 제외: 제외된 사람은 투표권을 받지 못하고, 기록에는 학번이 남지 않는다", async () => {
    const { d, election, E, vote } = await open();
    await vote(1);
    const target = await ctx.login(sid(2));
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: target.token, body: { studentId: sid(3), reason: "x" } })).status, 403);
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(99), reason: "x" } })).body.code, "NOT_ON_ROSTER");
    const r = await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(2), reason: "휴학 처리됨" } });
    assert.equal(r.status, 200);
    assert.deepEqual({ action: r.body.action, hadVoted: r.body.hadVoted }, { action: null, hadVoted: false });
    assert.equal((await obtainToken(ctx, election, target.token)).res.body.code, "NOT_ELIGIBLE");
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(2), reason: "x" } })).body.code, "ALREADY_EXCLUDED");
    // 이미 투표한 사람을 제외하면 그 사실이 함께 남는다 (비밀투표의 표는 골라낼 수 없어 오차로 센다)
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(1), reason: "선거권 없음" } })).body.hadVoted, true);
    const log = await audits(d.electionId, "electorate.exclude");
    assert.equal(log.length, 2);
    assert.ok(!JSON.stringify(log.map((x) => x.detail)).includes(sid(2)));
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.excluded, 2);
    ctx.clock.set(new Date((await closesAt(d.electionId)).getTime() + 1000));
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(3), reason: "x" } })).body.code, "ROSTER_CHANGE_CLOSED");
    ctx.clock.set(new Date());
  });

  it("조기 종료는 그대로 동작하고 응답에 승인 대기 여부가 함께 온다", async () => {
    const { d, E } = await open({ rules: { revote: false, allowEarlyClose: true } });
    const r = await ctx.call("POST", `${E}/close`, { token: t });
    assert.equal(r.status, 200);
    assert.deepEqual({ id: r.body.id, status: r.body.status, action: r.body.action }, { id: d.electionId, status: "CLOSED", action: null });
    assert.equal(ctx.box.registered.get(d.electionId)!.closesAt, r.body.closesAt);
  });
});
