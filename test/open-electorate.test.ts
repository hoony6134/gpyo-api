import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { type ElectionJson, trusteeKeygen } from "gpyo-crypto";
import { invalidImpact, quorumNeeded } from "../src/elections/open-electorate.js";
import { type Ctx, member, obtainToken, type Org, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;
const NOTE = "2026년 1학기 재학생 기준, 학사지원팀";
const CONTESTS = [
  { title: "대표", type: "SINGLE", options: [{ label: "기호 1", number: 1 }, { label: "기호 2", number: 2 }, { label: "기권" }] },
  { title: "회칙 개정", type: "YES_NO" },
];

type Made = { id: string; E: string; xs: string[]; election: ElectionJson };

describe("명부 없는 선거 (로그인한 모든 사용자)", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  const draftBody = (o: Record<string, unknown> = {}) => {
    const opensAt = new Date(ctx.clock.now().getTime() - HOUR);
    return {
      title: "학생총회 소집 요구", opensAt: opensAt.toISOString(), closesAt: new Date(opensAt.getTime() + 10 * HOUR).toISOString(),
      contests: CONTESTS, rules: { revote: false, abstain: true }, turnoutVisibility: "NONE", turnoutRefreshMin: 10, ballotType: "SECRET",
      electorateMode: "OPEN", electorateTotal: 40, electorateNote: NOTE, ...o,
    };
  };
  /** 투표 중인 명부 없는 선거. 개표 위원은 두 명(관리 권한이 없는 사람들). */
  const open = async (o: Record<string, unknown> = {}): Promise<Made> => {
    const el = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t, body: draftBody(o) });
    assert.equal(el.status, 201, JSON.stringify(el.body));
    const id: string = el.body.id;
    const E = `/elections/${id}`;
    if (o.ballotType === "OPEN") {
      assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
      return { id, E, xs: [], election: null as unknown as ElectionJson };
    }
    const trustees = [await ctx.login(sid(900), "위원0"), await ctx.login(sid(901), "위원1")];
    assert.equal((await ctx.call("PUT", `${E}/trustees`, { token: t, body: { userIds: trustees.map((x) => x.id) } })).status, 200);
    const xs: string[] = [];
    for (const [i, trustee] of trustees.entries()) {
      const k = trusteeKeygen(id, i);
      xs.push(k.x);
      assert.equal((await ctx.call("POST", `${E}/trustees/me/key`, { token: trustee.token, body: k.pub })).status, 200);
    }
    const fr = await ctx.call("POST", `${E}/freeze`, { token: t });
    assert.equal(fr.status, 200, JSON.stringify(fr.body));
    return { id, E, xs, election: ctx.box.registered.get(id)!.election };
  };
  const vote = async (m: Made, n: number, choices = [0, 0]) => {
    const u = await ctx.login(sid(n), `학생${n}`);
    const tk = await obtainToken(ctx, m.election, u.token);
    assert.equal(tk.res.status, 200, JSON.stringify(tk.res.body));
    ctx.box.cast(m.id, tk.token, tk.signature!, choices);
    return u;
  };
  const close = async (m: Made) => {
    const e = await ctx.prisma.election.findUniqueOrThrow({ where: { id: m.id } });
    ctx.clock.set(new Date(e.closesAt.getTime() + 1000));
  };
  const audits = (id: string, action: string) => ctx.prisma.auditLog.findMany({ where: { resourceId: id, action }, orderBy: { seq: "asc" } });
  const ids = async (m: Made, ...ns: number[]) =>
    (await ctx.prisma.electorateEntry.findMany({ where: { electionId: m.id, studentId: { in: ns.map(sid) } }, orderBy: { studentId: "asc" } })).map((x) => x.id);
  const mark = (m: Made, entryIds: string[], invalid: boolean, reason?: string, token = t) =>
    ctx.call("POST", `${m.E}/participants/mark`, { token, body: { entryIds, invalid, ...(reason ? { reason } : {}) } });

  it("초안: 명단 없이 만들고, 전체 학생 수는 1 이상의 정수이며 출처와 함께 있어야 확정된다", async () => {
    const post = (o: Record<string, unknown>) => ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t, body: draftBody(o) });
    assert.equal((await post({ electorateTotal: 0 })).status, 400);
    assert.equal((await post({ electorateTotal: 12.5 })).status, 400);
    assert.equal((await post({ electorateTotal: -3 })).status, 400);
    assert.equal((await post({ electorateMode: "EVERYONE" })).status, 400);
    const noRoster = await post({ electorateMode: "ROSTER" });
    assert.equal(noRoster.status, 400, "명부 방식은 명단이 있어야 한다");
    assert.equal(noRoster.body.code, "VALIDATION_FAILED");

    const el = await post({ electorateTotal: undefined, electorateNote: undefined, ballotType: "OPEN" });
    assert.equal(el.status, 201);
    const E = `/elections/${el.body.id}`;
    const need = await ctx.call("POST", `${E}/freeze`, { token: t });
    assert.equal(need.status, 422);
    assert.equal(need.body.code, "ELECTORATE_TOTAL_REQUIRED");
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateTotal: 1300 } })).status, 200);
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).body.code, "ELECTORATE_TOTAL_REQUIRED", "출처가 없으면 확정하지 않는다");
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateTotal: 0 } })).status, 400);
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateNote: `  ${NOTE}  ` } })).status, 200);
    const draft = await ctx.call("GET", `${E}/admin`, { token: t });
    assert.deepEqual(
      { mode: draft.body.electorateMode, total: draft.body.electorateTotal, note: draft.body.electorateNote, roster: draft.body.groupVersionId, electorate: draft.body.electorate },
      { mode: "OPEN", total: 1300, note: NOTE, roster: null, electorate: null },
    );
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);

    const admin = await ctx.call("GET", `${E}/admin`, { token: t });
    const expected = createHash("sha256").update(`{"electorateMode":"OPEN","electorateNote":${JSON.stringify(NOTE)},"electorateTotal":1300}`).digest("hex");
    assert.deepEqual(
      { electorate: admin.body.electorate, issued: admin.body.issued, invalid: admin.body.invalid, valid: admin.body.valid, rosterHash: admin.body.rosterHash },
      { electorate: 1300, issued: 0, invalid: 0, valid: 0, rosterHash: expected },
    );
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: el.body.id } }), 0, "확정할 때 명부를 뜨지 않는다");
    const frozen = (await audits(el.body.id, "election.freeze"))[0].detail as Record<string, unknown>;
    assert.equal(frozen.electorateMode, "OPEN");
    assert.equal(frozen.electorateTotal, 1300);
    // 확정한 뒤에는 수도 방식도 바꿀 수 없다
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateTotal: 5 } })).body.code, "ELECTION_NOT_DRAFT");
    // 명부가 없으므로 명부를 고치는 길과 선거인 제외, 이의신청은 닫혀 있다
    assert.equal((await ctx.call("POST", `${E}/electorate`, { token: t, body: { op: "ADD", studentId: sid(1), name: "김지스트", reason: "x" } })).body.code, "OPEN_ELECTORATE");
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(1), reason: "x" } })).body.code, "OPEN_ELECTORATE");
    const stranger = await ctx.login(sid(1));
    assert.equal((await ctx.call("POST", `${E}/eligibility-requests`, { token: stranger.token, body: { reason: "넣어 주세요" } })).body.code, "ALREADY_ELIGIBLE");
    const roster = await ctx.call("GET", `${E}/electorate`, { token: t });
    assert.deepEqual({ rows: roster.body.rows, electorate: roster.body.electorate, lockedReason: roster.body.lockedReason }, { rows: [], electorate: 1300, lockedReason: "OPEN_ELECTORATE" });
  });

  it("명단으로 바꾸거나 되돌리면 지정한 명단과 수가 따라 바뀐다", async () => {
    const group = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t, body: { name: "바꾸기용 명단" } });
    const ver = await ctx.call("POST", `/groups/${group.body.id}/versions`, { token: t, body: { rows: [{ studentId: sid(1), name: "김지스트" }] } });
    const el = await ctx.call("POST", `/orgs/${org.orgId}/elections`, {
      token: t, body: draftBody({ electorateMode: "ROSTER", electorateTotal: undefined, electorateNote: undefined, groupVersionId: ver.body.versionId }),
    });
    assert.equal(el.status, 201);
    const E = `/elections/${el.body.id}`;
    assert.equal((await ctx.call("POST", `${E}/electorate`, { token: t, body: { op: "RETAKE" } })).status, 200);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: el.body.id } }), 1);
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateMode: "OPEN", electorateTotal: 30, electorateNote: NOTE } })).status, 200);
    const a = await ctx.call("GET", `${E}/admin`, { token: t });
    assert.deepEqual({ mode: a.body.electorateMode, roster: a.body.groupVersionId }, { mode: "OPEN", roster: null });
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: el.body.id } }), 0, "미리 떠 둔 명부는 버린다");
    assert.equal((await ctx.call("PATCH", E, { token: t, body: { electorateMode: "ROSTER", groupVersionId: ver.body.versionId } })).status, 200);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.groupVersionId, ver.body.versionId);
  });

  it("명부에 없는 사람도 투표권을 한 번 받고, 받을 때 참여 기록이 생긴다", async () => {
    const m = await open({ turnoutVisibility: "ELECTORATE", turnoutRefreshMin: 0, rules: { revote: false, quorum: { enabled: true, turnoutPct: 10 }, milestones: [{ percent: 5 }] } });
    const u = await ctx.login(sid(11), "한빛");
    const before = await ctx.call("GET", m.E, { token: u.token });
    assert.equal(before.status, 200);
    assert.deepEqual(
      { eligible: before.body.me.eligible, issued: before.body.me.tokenIssuedAt, mode: before.body.electorateMode, total: before.body.electorateTotal, note: before.body.electorateNote },
      { eligible: true, issued: null, mode: "OPEN", total: 40, note: NOTE },
    );
    const first = await obtainToken(ctx, m.election, u.token);
    assert.equal(first.res.status, 200);
    const again = await obtainToken(ctx, m.election, u.token);
    assert.equal(again.res.status, 409);
    assert.equal(again.res.body.code, "TOKEN_ALREADY_ISSUED");
    const rows = await ctx.prisma.electorateEntry.findMany({ where: { electionId: m.id } });
    assert.equal(rows.length, 1);
    assert.deepEqual(
      { studentId: rows[0].studentId, name: rows[0].name, source: rows[0].source, userId: rows[0].userId, email: rows[0].email, issued: rows[0].tokenIssuedAt !== null },
      { studentId: sid(11), name: "한빛", source: "LOGIN", userId: u.id, email: null, issued: true },
    );
    // 동시에 여러 번 요청해도 한 번만 받는다
    const w = await ctx.login(sid(12));
    const burst = await Promise.all(Array.from({ length: 5 }, () => obtainToken(ctx, m.election, w.token)));
    assert.equal(burst.filter((r) => r.res.status === 200).length, 1);
    assert.equal(burst.filter((r) => r.res.body.code === "TOKEN_ALREADY_ISSUED").length, 4);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: m.id } }), 2);
    // 발급 기록에는 누가 받았는지 남기지 않는다
    for (const a of await audits(m.id, "token.issue")) assert.equal(a.actorId, null);

    // 투표율: 분모는 관리자가 적은 전체 학생 수
    const turnout = await ctx.call("GET", `${m.E}/turnout`, { token: (await ctx.login(sid(13))).token });
    assert.equal(turnout.status, 200, "로그인한 사람은 누구나 본다");
    assert.deepEqual(
      { electorate: turnout.body.electorate, voted: turnout.body.voted, invalid: turnout.body.invalid, valid: turnout.body.valid, pct: turnout.body.pct, quorumMet: turnout.body.quorumMet, mode: turnout.body.electorateMode, note: turnout.body.electorateNote },
      { electorate: 40, voted: 2, invalid: 0, valid: 2, pct: 5, quorumMet: false, mode: "OPEN", note: NOTE },
    );
    assert.deepEqual(turnout.body.milestones, [{ percent: 5, reached: true, remaining: 0 }]);
    assert.equal((await ctx.call("GET", `${m.E}/turnout`)).status, 401);
  });

  it("확인된 단체의 선거만 모두의 목록에 나오고, 초안은 누구에게도 열리지 않는다", async () => {
    const m = await open();
    const stranger = await ctx.login(sid(21));
    const listed = async () => (await ctx.call("GET", "/elections", { token: stranger.token })).body.filter((x: { id: string }) => x.id === m.id);
    assert.equal((await listed()).length, 0);
    assert.equal((await ctx.call("GET", m.E, { token: stranger.token })).status, 200, "주소로 들어가면 참여할 수 있다");
    assert.equal((await ctx.call("POST", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
    const mine = await listed();
    assert.deepEqual({ n: mine.length, eligible: mine[0].eligible, mode: mine[0].electorateMode }, { n: 1, eligible: true, mode: "OPEN" });
    assert.equal((await ctx.call("DELETE", `/orgs/${org.orgId}/verify`, { token: org.admin.token })).status, 200);
    await vote(m, 21);
    assert.equal((await listed()).length, 1, "참여한 선거는 목록에 남는다");

    const draft = await ctx.call("POST", `/orgs/${org.orgId}/elections`, { token: t, body: draftBody() });
    assert.equal((await ctx.call("GET", `/elections/${draft.body.id}`, { token: stranger.token })).status, 403);
    const early = await open({ opensAt: new Date(ctx.clock.now().getTime() + HOUR).toISOString(), closesAt: new Date(ctx.clock.now().getTime() + 5 * HOUR).toISOString() });
    const notYet = await obtainToken(ctx, early.election, stranger.token);
    assert.equal(notYet.res.body.code, "ELECTION_NOT_OPEN");
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: early.id } }), 0);
  });

  it("무효 표시: 마감 뒤에만, 사유와 함께, 되돌릴 수 있고 개표 기준은 유효 참여 수로 견준다", async () => {
    // 투표 중 열람은 기본으로 닫혀 있다 (켜지 않은 선거)
    const closedWhileOpen = await open();
    assert.equal((await ctx.call("GET", `${closedWhileOpen.E}/participants`, { token: t })).body.code, "VOTER_LIST_AFTER_CLOSE");

    const m = await open({ turnoutVisibility: "PUBLIC", turnoutRefreshMin: 0, rules: { revote: false, abstain: true, quorum: { enabled: true, turnoutPct: 10 }, voterList: { whileOpen: true } } });
    for (const n of [31, 32, 33, 34]) await vote(m, n, [0, 0]);
    for (const n of [35, 36]) await vote(m, n, [1, 1]);

    // 투표 중(whileOpen 을 켠 선거): 보기만 된다
    const outsider = await ctx.login(sid(31));
    assert.equal((await ctx.call("GET", `${m.E}/participants`, { token: outsider.token })).status, 403);
    const live = await ctx.call("GET", `${m.E}/participants`, { token: t });
    assert.equal(live.status, 200);
    assert.deepEqual(live.body.counts, { total: 40, participants: 6, invalid: 0, valid: 6 });
    assert.deepEqual({ canMark: live.body.canMark, why: live.body.markBlockedBy, basis: live.body.basis }, { canMark: false, why: "ELECTION_NOT_CLOSED", basis: "TOKEN_ISSUED" });
    assert.deepEqual(Object.keys(live.body.rows[0]).sort(), ["id", "invalid", "invalidAt", "invalidReason", "name", "studentId"]);
    // 행의 id 는 무작위 UUID 다: 만든 시각이나 순번이 들어 있지 않아 발급 순서를 알려 주지 않는다
    for (const row of live.body.rows) assert.match(row.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const [a, b, c] = await ids(m, 31, 32, 35);
    assert.equal((await mark(m, [a], true, "휴학생")).body.code, "ELECTION_NOT_CLOSED");
    const viewed = await audits(m.id, "participants.view");
    assert.deepEqual(viewed[0].detail, { filter: "all", count: 6, offset: 0, limit: 50, searched: false });

    await close(m);
    assert.equal((await mark(m, [a], true)).status, 400, "사유가 있어야 한다");
    assert.equal((await mark(m, [a, "없는-id"], true, "휴학생")).body.code, "NOT_A_PARTICIPANT");
    assert.equal((await mark(m, [a], true, "휴학생", outsider.token)).status, 403);
    const one = await mark(m, [a], true, "휴학생으로 확인");
    assert.equal(one.status, 200, JSON.stringify(one.body));
    assert.deepEqual({ action: one.body.action, changed: one.body.changed, participants: one.body.participants, invalid: one.body.invalid, valid: one.body.valid }, { action: null, changed: 1, participants: 6, invalid: 1, valid: 5 });
    assert.equal((await mark(m, [a], true, "한 번 더")).body.changed, 0, "이미 무효인 사람은 그대로다");
    const two = await mark(m, [b, c], true, "졸업생");
    assert.deepEqual({ invalid: two.body.invalid, valid: two.body.valid }, { invalid: 3, valid: 3 });

    // 유효 참여 3명 < 40명의 10% (4명): 개표 기준 미달
    const admin = await ctx.call("GET", `${m.E}/admin`, { token: t });
    assert.deepEqual({ issued: admin.body.issued, invalid: admin.body.invalid, valid: admin.body.valid, quorumMet: admin.body.quorumMet }, { issued: 6, invalid: 3, valid: 3, quorumMet: false });
    const turnout = await ctx.call("GET", `${m.E}/turnout`);
    assert.deepEqual({ voted: turnout.body.voted, invalid: turnout.body.invalid, valid: turnout.body.valid, pct: turnout.body.pct, quorumMet: turnout.body.quorumMet }, { voted: 6, invalid: 3, valid: 3, pct: 7.5, quorumMet: false });
    assert.equal((await ctx.call("POST", `${m.E}/tally/release`, { token: t })).body.code, "QUORUM_NOT_MET");

    // 되돌리면 다시 충족한다. 표는 한 번도 건드리지 않는다.
    const back = await mark(m, [c], false);
    assert.deepEqual({ changed: back.body.changed, invalid: back.body.invalid, valid: back.body.valid }, { changed: 1, invalid: 2, valid: 4 });
    assert.equal(ctx.box.boards.get(m.id)!.entries.length, 6);
    const filtered = await ctx.call("GET", `${m.E}/participants?filter=invalid`, { token: t });
    assert.deepEqual(filtered.body.rows.map((r: { studentId: string; invalid: boolean; invalidReason: string }) => [r.studentId, r.invalid, r.invalidReason]), [[sid(31), true, "휴학생으로 확인"], [sid(32), true, "졸업생"]]);
    assert.equal((await ctx.call("GET", `${m.E}/participants?filter=valid&q=${sid(35)}`, { token: t })).body.total, 1);

    // 감사 로그: 참여 기록의 id 와 수만
    const marks = [...(await audits(m.id, "participants.mark_invalid")), ...(await audits(m.id, "participants.mark_valid"))];
    assert.equal(marks.length, 4);
    assert.deepEqual(marks[2].detail, { entryIds: [b, c], requested: 2, changed: 2, invalidBefore: 1, invalid: 3, valid: 3, quorumMet: false, actionId: null });
    const text = JSON.stringify(marks.map((x) => x.detail));
    for (const n of [31, 32, 35]) assert.ok(!text.includes(sid(n)) && !text.includes(`학생${n}`) && !text.includes("휴학생"), "학번, 이름, 사유는 적지 않는다");

    // 개표
    assert.equal((await ctx.call("GET", `${m.E}/participants/summary`)).status, 401, "공표 전에는 로그인이 필요하다");
    assert.equal((await ctx.call("GET", `${m.E}/participants/summary`, { token: outsider.token })).status, 403);
    assert.equal((await ctx.call("POST", `${m.E}/tally/release`, { token: t })).status, 200);
    ctx.box.decrypt(m.id, m.xs);
    const tally = await ctx.call("POST", `${m.E}/tally`, { token: t });
    assert.equal(tally.status, 200, JSON.stringify(tally.body));
    const stored = await ctx.call("GET", `${m.E}/tally`, { token: t });
    assert.deepEqual(stored.body.counts, [[4, 2, 0], [4, 2]], "무효로 표시해도 득표는 그대로다");
    assert.deepEqual({ electorate: stored.body.electorate, issued: stored.body.issued, pct: stored.body.outcome.turnoutPct, quorum: stored.body.outcome.quorum }, { electorate: 40, issued: 6, pct: 10, quorum: { quorumPct: 10, quorumMet: true } });

    // 무효 2명 = 표 차이 2: 결과가 바뀔 수 있는 범위
    const s2 = await ctx.call("GET", `${m.E}/participants/summary`, { token: t });
    assert.equal(s2.status, 200);
    assert.deepEqual(
      { total: s2.body.total, note: s2.body.note, participants: s2.body.participants, invalid: s2.body.invalid, valid: s2.body.valid, pct: s2.body.pct, quorumPct: s2.body.quorumPct, quorumMet: s2.body.quorumMet, quorumNeeded: s2.body.quorumNeeded, atRisk: s2.body.atRisk },
      { total: 40, note: NOTE, participants: 6, invalid: 2, valid: 4, pct: 10, quorumPct: 10, quorumMet: true, quorumNeeded: 4, atRisk: true },
    );
    assert.deepEqual(s2.body.contests, [
      { title: "대표", margin: 2, atRisk: true, holds: false, worstCase: { result: "TIE", winner: null, votes: 2, needed: null } },
      { title: "회칙 개정", margin: 2, atRisk: true, holds: false, worstCase: { result: "REJECTED", winner: null, votes: 2, needed: 3 } },
    ]);
    assert.match(s2.body.participantsHash, /^[0-9a-f]{64}$/);

    // 무효 1명 < 표 차이: 가장 불리하게 가정해도 결과가 같다
    assert.equal((await mark(m, [b], false)).status, 200);
    const s1 = await ctx.call("GET", `${m.E}/participants/summary`, { token: t });
    assert.deepEqual({ invalid: s1.body.invalid, atRisk: s1.body.atRisk }, { invalid: 1, atRisk: false });
    assert.deepEqual(s1.body.contests.map((x: { holds: boolean; worstCase: { result: string; votes: number } }) => [x.holds, x.worstCase.result, x.worstCase.votes]), [[true, "ELECTED", 3], [true, "PASSED", 3]]);

    // 개표한 뒤 무효 표시로 기준 아래로 내려가면 결과에 적힌 충족 여부도 따라 바뀐다. 득표는 그대로다.
    assert.equal((await mark(m, [b, c], true, "재확인")).body.valid, 3);
    const low = await ctx.call("GET", `${m.E}/tally`, { token: t });
    assert.deepEqual({ counts: low.body.counts, pct: low.body.outcome.turnoutPct, quorum: low.body.outcome.quorum }, { counts: [[4, 2, 0], [4, 2]], pct: 7.5, quorum: { quorumPct: 10, quorumMet: false } });
    assert.equal((await mark(m, [b, c], false)).body.valid, 5);

    // 공표한 뒤에는 바꿀 수 없고, 숫자는 로그인 없이 볼 수 있다. 이름은 어디에도 없다.
    assert.equal((await ctx.call("POST", `${m.E}/publish`, { token: t })).status, 200);
    assert.equal((await mark(m, [b], true, "늦은 발견")).body.code, "ALREADY_PUBLISHED");
    assert.equal((await mark(m, [a], false)).body.code, "ALREADY_PUBLISHED");
    const pub = await ctx.call("GET", `${m.E}/participants/summary`);
    assert.equal(pub.status, 200);
    assert.deepEqual({ participants: pub.body.participants, invalid: pub.body.invalid, valid: pub.body.valid, total: pub.body.total, pct: pub.body.pct, atRisk: pub.body.atRisk }, { participants: 6, invalid: 1, valid: 5, total: 40, pct: 12.5, atRisk: false });
    const body = JSON.stringify(pub.body);
    for (const n of [31, 32, 33, 34, 35, 36]) assert.ok(!body.includes(sid(n)) && !body.includes(`학생${n}`));
    const result = await ctx.call("GET", `${m.E}/result`);
    assert.deepEqual({ electorate: result.body.electorate, issued: result.body.issued, pct: result.body.outcome.turnoutPct, quorumMet: result.body.outcome.quorum.quorumMet }, { electorate: 40, issued: 6, pct: 12.5, quorumMet: true });
    assert.equal((await ctx.prisma.election.findUniqueOrThrow({ where: { id: m.id } })).participantsHash, pub.body.participantsHash);
  });

  it("명단과 대조: 명단에 없는 참여자를 후보로 돌려주고, 확인한 뒤에 표시한다", async () => {
    const m = await open();
    for (const n of [41, 42, 43, 44]) await vote(m, n);
    const group = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t, body: { name: "2026-1 재학생" } });
    const ver = await ctx.call("POST", `/groups/${group.body.id}/versions`, {
      token: t, body: { rows: [{ studentId: sid(41), name: "학생41" }, { studentId: sid(43), name: "학생43" }, { studentId: sid(77), name: "안 온 사람" }] },
    });
    assert.equal(ver.status, 201);
    await close(m);
    const cmp = await ctx.call("POST", `${m.E}/participants/compare`, { token: t, body: { groupVersionId: ver.body.versionId } });
    assert.equal(cmp.status, 200, JSON.stringify(cmp.body));
    assert.deepEqual(
      { label: cmp.body.rosterLabel, rosterMembers: cmp.body.rosterMembers, participants: cmp.body.participants, matched: cmp.body.matched, missing: cmp.body.missing, alreadyInvalid: cmp.body.alreadyInvalid, truncated: cmp.body.truncated },
      { label: "2026-1 재학생 v1", rosterMembers: 3, participants: 4, matched: 2, missing: 2, alreadyInvalid: 0, truncated: false },
    );
    assert.deepEqual(cmp.body.rows.map((r: { studentId: string }) => r.studentId), [sid(42), sid(44)]);
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: m.id, invalidAt: { not: null } } }), 0, "대조만으로는 아무것도 바뀌지 않는다");
    assert.equal((await ctx.call("POST", `${m.E}/participants/compare`, { token: t, body: { groupVersionId: "없는-명단" } })).status, 404);
    const cmpAudit = (await audits(m.id, "participants.compare"))[0].detail;
    assert.deepEqual(cmpAudit, { groupVersionId: ver.body.versionId, filtered: false, rosterMembers: 3, participants: 4, missing: 2 });

    const done = await ctx.call("POST", `${m.E}/participants/mark`, {
      token: t, body: { entryIds: cmp.body.rows.map((r: { id: string }) => r.id), invalid: true, reason: "재학생 명단에 없음", groupVersionId: ver.body.versionId },
    });
    assert.deepEqual({ changed: done.body.changed, invalid: done.body.invalid, valid: done.body.valid }, { changed: 2, invalid: 2, valid: 2 });
    const log = (await audits(m.id, "participants.mark_invalid"))[0].detail as Record<string, unknown>;
    assert.equal(log.comparedWith, ver.body.versionId);
    const again = await ctx.call("POST", `${m.E}/participants/compare`, { token: t, body: { groupVersionId: ver.body.versionId } });
    assert.equal(again.body.alreadyInvalid, 2);
  });

  it("다자 승인: 확정 후 명부 변경의 승인자 수가 2 이상이면 다른 사람이 승인해야 표시된다", async () => {
    // 승인할 사람은 선거를 확정하기 전에 세워 둔다: 확정한 뒤에 받은 권한으로는 승인할 수 없다
    const second = await member(ctx, org, 950);
    const m = await open({ approvalRules: { ROSTER_CHANGE_AFTER_FREEZE: 2, countProposer: true } });
    for (const n of [51, 52, 53]) await vote(m, n);
    await close(m);
    const [a, b] = await ids(m, 51, 52);
    const asked = await mark(m, [a, b], true, "대리 참여 의심");
    assert.equal(asked.status, 200);
    assert.equal(asked.body.action.status, "PENDING");
    assert.deepEqual(
      { kind: asked.body.action.kind, need: asked.body.action.requiredApprovals, op: asked.body.action.change.op, count: asked.body.action.change.count, studentId: asked.body.action.change.studentId },
      { kind: "ROSTER_CHANGE_AFTER_FREEZE", need: 1, op: "MARK_INVALID", count: 2, studentId: null },
    );
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: m.id, invalidAt: { not: null } } }), 0);
    const self = await ctx.call("POST", `${m.E}/actions/${asked.body.action.id}/approve`, { token: t, body: {} });
    assert.equal(self.body.code, "SELF_APPROVAL");
    const late = await member(ctx, org, 951);
    assert.equal((await ctx.call("POST", `${m.E}/actions/${asked.body.action.id}/approve`, { token: late.token, body: {} })).body.code, "APPROVER_NOT_STANDING");
    const ok = await ctx.call("POST", `${m.E}/actions/${asked.body.action.id}/approve`, { token: second.token, body: {} });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.deepEqual({ status: ok.body.action.status, invalid: ok.body.invalid, valid: ok.body.valid }, { status: "EXECUTED", invalid: 2, valid: 1 });
    const list = await ctx.call("GET", `${m.E}/participants`, { token: t });
    assert.deepEqual({ invalid: list.body.counts.invalid, need: list.body.requiredApprovals, canMark: list.body.canMark }, { invalid: 2, need: 1, canMark: true });
    const log = (await audits(m.id, "participants.mark_invalid"))[0];
    assert.equal(log.actorId, org.orgAdmin.id, "실행 기록의 행위자는 발의자다");
    assert.deepEqual((log.detail as { approverIds: string[] }).approverIds, [second.id]);
  });

  it("기명투표와 함께: 처음 표를 낼 때 참여 기록이 생기고, 무효로 표시해도 표는 그대로 센다", async () => {
    // 참여 현황 보기를 꺼 두어도 명부 없는 선거의 참여자는 볼 수 있다: 자격을 확인하는 유일한 길이다.
    const m = await open({ ballotType: "OPEN", rules: { revote: false, quorum: { enabled: true, turnoutPct: 5 }, voterList: { enabled: false } } });
    const cast = async (n: number, choices: number[]) => {
      const u = await ctx.login(sid(n), `학생${n}`);
      return ctx.call("POST", `${m.E}/open-ballot`, { token: u.token, body: { choices } });
    };
    assert.equal((await cast(61, [0, 0])).status, 200);
    assert.equal((await cast(62, [0, 0])).status, 200);
    assert.equal((await cast(63, [1, 1])).status, 200);
    assert.equal((await cast(61, [1, 1])).body.code, "ALREADY_VOTED");
    assert.equal(await ctx.prisma.electorateEntry.count({ where: { electionId: m.id, source: "LOGIN", tokenIssuedAt: { not: null } } }), 3);
    await close(m);
    const live = await ctx.call("GET", `${m.E}/participants`, { token: t });
    assert.equal(live.body.basis, "BALLOT_CAST");
    const [a] = await ids(m, 61);
    assert.equal((await mark(m, [a], true, "교환학생")).body.valid, 2);
    assert.equal((await ctx.call("POST", `${m.E}/tally`, { token: t })).status, 200);
    const stored = await ctx.call("GET", `${m.E}/tally`, { token: t });
    assert.deepEqual({ counts: stored.body.counts, ballots: stored.body.ballots, electorate: stored.body.electorate, issued: stored.body.issued, pct: stored.body.outcome.turnoutPct }, { counts: [[2, 1, 0], [2, 1]], ballots: 3, electorate: 40, issued: 3, pct: 5 });
    const s = await ctx.call("GET", `${m.E}/participants/summary`, { token: t });
    assert.deepEqual({ invalid: s.body.invalid, atRisk: s.body.atRisk, ballotType: s.body.ballotType }, { invalid: 1, atRisk: true, ballotType: "OPEN" });
  });

  it("미개표 종결한 선거도 참여 수와 개표 기준을 공개한다", async () => {
    const m = await open({ rules: { revote: false, quorum: { enabled: true, turnoutPct: 50 } } });
    await vote(m, 71);
    await close(m);
    assert.equal((await ctx.call("POST", `${m.E}/close-unopened`, { token: t, body: { reason: "개표 기준 미달" } })).status, 200);
    const s = await ctx.call("GET", `${m.E}/participants/summary`);
    assert.deepEqual(
      { status: s.body.status, participants: s.body.participants, valid: s.body.valid, total: s.body.total, pct: s.body.pct, quorumMet: s.body.quorumMet, quorumNeeded: s.body.quorumNeeded, contests: s.body.contests },
      { status: "CLOSED_UNOPENED", participants: 1, valid: 1, total: 40, pct: 2.5, quorumMet: false, quorumNeeded: 20, contests: null },
    );
    const r = await ctx.call("GET", `${m.E}/result`);
    assert.deepEqual({ electorate: r.body.electorate, issued: r.body.issued, pct: r.body.outcome.turnoutPct }, { electorate: 40, issued: 1, pct: 2.5 });
    const [a] = await ids(m, 71);
    assert.equal((await mark(m, [a], true, "늦음")).body.code, "ELECTION_ENDED");
  });

  it("명부로 치르는 선거에는 참여자 화면이 없다", async () => {
    const group = await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t, body: { name: "명부 방식" } });
    const ver = await ctx.call("POST", `/groups/${group.body.id}/versions`, { token: t, body: { rows: [{ studentId: sid(1), name: "김지스트" }] } });
    const el = await ctx.call("POST", `/orgs/${org.orgId}/elections`, {
      token: t, body: draftBody({ electorateMode: undefined, electorateTotal: undefined, electorateNote: undefined, groupVersionId: ver.body.versionId, ballotType: "OPEN" }),
    });
    const E = `/elections/${el.body.id}`;
    assert.equal((await ctx.call("POST", `${E}/freeze`, { token: t })).status, 200);
    assert.equal((await ctx.call("GET", `${E}/participants/summary`, { token: t })).status, 404);
    const entry = await ctx.prisma.electorateEntry.findFirstOrThrow({ where: { electionId: el.body.id } });
    await ctx.clock.set(new Date(ctx.clock.now().getTime() + 20 * HOUR));
    assert.equal((await ctx.call("GET", `${E}/participants`, { token: t })).body.code, "NOT_OPEN_ELECTORATE");
    assert.equal((await ctx.call("POST", `${E}/participants/mark`, { token: t, body: { entryIds: [entry.id], invalid: true, reason: "x" } })).body.code, "NOT_OPEN_ELECTORATE");
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.electorateMode, "ROSTER");
  });
});

describe("무효 처리의 영향 계산", () => {
  const single = (winRule?: unknown) => ({
    title: "대표", type: "SINGLE", winRule,
    options: [{ label: "기호 1", abstain: false }, { label: "기호 2", abstain: false }, { label: "기권", abstain: true }],
  });
  const yesNo = (winRule?: unknown) => ({ title: "안건", type: "YES_NO", winRule, options: [{ label: "찬성", abstain: false }, { label: "반대", abstain: false }] });

  it("최다 득표: 무효 수가 표 차이보다 적으면 그대로, 같거나 많으면 바뀔 수 있다", () => {
    const at = (m: number) => invalidImpact(single(), [10, 7, 5], 100, 3, m);
    assert.deepEqual(at(0), { margin: 3, atRisk: false, holds: true, worstCase: { result: "ELECTED", winner: 0, votes: 10, needed: null } });
    assert.deepEqual({ atRisk: at(2).atRisk, votes: at(2).worstCase!.votes }, { atRisk: false, votes: 8 });
    assert.deepEqual(at(3), { margin: 3, atRisk: true, holds: false, worstCase: { result: "TIE", winner: null, votes: 7, needed: null } });
    assert.deepEqual({ atRisk: at(4).atRisk, result: at(4).worstCase!.result, winner: at(4).worstCase!.winner }, { atRisk: true, result: "ELECTED", winner: 1 });
    assert.equal(at(999).worstCase!.votes, 7, "득표보다 많이 빼지 않는다");
  });

  it("찬반: 가결은 찬성에서, 부결은 반대에서 뺀다", () => {
    const passed = (m: number) => invalidImpact(yesNo(), [60, 40], 200, 20, m);
    assert.equal(passed(19).holds, true);
    assert.deepEqual(passed(20).worstCase, { result: "REJECTED", winner: null, votes: 40, needed: 41 });
    const rejected = (m: number) => invalidImpact(yesNo(), [40, 60], 200, 20, m);
    assert.equal(rejected(20).holds, true, "찬반 동수는 과반이 아니다");
    assert.deepEqual(rejected(21), { margin: 20, atRisk: true, holds: false, worstCase: { result: "PASSED", winner: 0, votes: 40, needed: 40 } });
  });

  it("3분의 2 기준과 전체 선거인 과반 기준은 표 차이가 아니라 기준으로 견준다", () => {
    const twoThirds = (m: number) => invalidImpact(yesNo({ kind: "TWO_THIRDS_VALID" }), [70, 30], 200, 40, m);
    assert.equal(twoThirds(10).holds, true, "60/90 은 3분의 2 이상");
    assert.equal(twoThirds(11).holds, false, "59/89 는 3분의 2 미만이다. 표 차이(40)보다 훨씬 적은 수로도 바뀐다");
    const ofAll = (m: number) => invalidImpact(yesNo({ kind: "MAJORITY_ELECTORATE" }), [40, 10], 100, 30, m);
    assert.deepEqual({ atRisk: ofAll(35).atRisk, holds: ofAll(35).holds }, { atRisk: false, holds: true }, "반대표를 모두 빼도 전체의 과반이 되지 않는다");
  });

  it("동률과 과반 미달은 다른 쪽에서 빼 본다. 순위 선택은 표 차이로만 본다", () => {
    assert.equal(invalidImpact(single(), [5, 5, 0], 100, 0, 1).holds, false);
    assert.equal(invalidImpact(single(), [5, 5, 0], 100, 0, 0).atRisk, false);
    const noMajority = (m: number) => invalidImpact(single({ kind: "MAJORITY_CAST" }), [10, 6, 6], 100, 4, m);
    assert.equal(noMajority(0).worstCase!.result, "NO_MAJORITY");
    assert.equal(noMajority(2).holds, true, "10/20 은 과반이 아니다");
    assert.equal(noMajority(3).holds, false, "10/19 는 과반이다");
    assert.deepEqual(invalidImpact(single(), [], 100, 3, 3, true), { margin: 3, atRisk: true, holds: null, worstCase: null });
    assert.equal(invalidImpact(single(), [], 100, 3, 2, true).atRisk, false);
  });

  it("개표 기준을 넘는 가장 적은 수는 기존 셈법(이상·초과)과 같다", () => {
    assert.equal(quorumNeeded({ quorum: { enabled: true, turnoutPct: 50 } }, 40), 20);
    assert.equal(quorumNeeded({ quorum: { enabled: true, turnoutPct: 50, strict: true } }, 40), 21);
    assert.equal(quorumNeeded({ quorum: { enabled: true, turnoutPct: 33 } }, 1300), 429);
    assert.equal(quorumNeeded({ quorum: { enabled: true, turnoutPct: 33.3 } }, 10), 4);
    assert.equal(quorumNeeded({ quorum: { enabled: false, turnoutPct: 50 } }, 40), null);
    assert.equal(quorumNeeded({}, 40), null);
  });
});
