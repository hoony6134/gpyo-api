import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { contentHash } from "../src/rosters/roster-parser.js";
import { type Ctx, type Draft, freeze, member, obtainToken, type Org, setupDraft, setupOrg, sid, startApp } from "./helpers.js";

const HOUR = 3_600_000;

describe("투표 시작 전 선거인 명부 수정", () => {
  let ctx: Ctx;
  let org: Org;
  let t: string;
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    t = org.orgAdmin.token;
  });
  after(() => ctx.close());

  const edit = (d: Draft, body: Record<string, unknown>, token = t) => ctx.call("POST", `/elections/${d.electionId}/electorate`, { token, body });
  const list = (d: Draft, query = "", token = t) => ctx.call("GET", `/elections/${d.electionId}/electorate${query}`, { token });
  const row = (d: Draft) => ctx.prisma.election.findUniqueOrThrow({ where: { id: d.electionId } });
  const entries = (d: Draft) => ctx.prisma.electorateEntry.findMany({ where: { electionId: d.electionId }, orderBy: { studentId: "asc" } });
  const hashOf = async (d: Draft) => contentHash(await entries(d));
  const idOf = async (d: Draft, studentId: string) => (await ctx.prisma.electorateEntry.findUniqueOrThrow({ where: { electionId_studentId: { electionId: d.electionId, studentId } } })).id;
  const audits = (d: Draft) => ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: { in: ["add", "update", "remove", "retake", "clear", "exclude"].map((x) => `electorate.${x}`) } }, orderBy: { seq: "asc" } });
  const members = [
    { studentId: sid(1), name: "가나다", category: "G" }, { studentId: sid(2), name: "라마바", category: "G" },
    { studentId: sid(3), name: "사아자", category: "I" }, { studentId: sid(4), name: "차카타", category: "I" },
  ];
  /** 확정했고 한 시간 뒤에 열리는 선거 */
  const frozen = async (o: Parameters<typeof setupDraft>[2] = {}) => {
    const d = await setupDraft(ctx, org, { members, trustees: 2, opensInMs: HOUR, durationMs: 10 * HOUR, ...o });
    const election = await freeze(ctx, org, d);
    return { d, election, E: `/elections/${d.electionId}` };
  };

  it("초안: 명단에서 미리 떠서 고칠 수 있고, 확정하면 고친 명부가 그대로 굳는다", async () => {
    const d = await setupDraft(ctx, org, { members, trustees: 2, opensInMs: HOUR, durationMs: 10 * HOUR });
    const first = await list(d);
    assert.deepEqual(
      { status: first.body.status, snapshot: first.body.snapshot, electorate: first.body.electorate, editable: first.body.editable, need: first.body.requiredApprovals },
      { status: "DRAFT", snapshot: false, electorate: 0, editable: true, need: 0 },
    );
    assert.equal((await edit(d, { op: "ADD", studentId: sid(9), name: "새사람" })).body.code, "NO_ELECTORATE_SNAPSHOT");

    // 초안에서는 사유 없이 바로 실행된다
    const taken = await edit(d, { op: "RETAKE", categoryFilter: "G" });
    assert.deepEqual({ status: taken.status, action: taken.body.action, electorate: taken.body.electorate }, { status: 200, action: null, electorate: 2 });
    assert.equal((await row(d)).categoryFilter, "G");
    assert.equal((await row(d)).rosterHash, null, "해시는 확정할 때 공개한다");

    assert.equal((await edit(d, { op: "ADD", studentId: "1234", name: "x" })).body.code, "INVALID_STUDENT_ID");
    assert.equal((await edit(d, { op: "ADD", studentId: sid(9), name: "  " })).status, 400);
    assert.equal((await edit(d, { op: "ADD", studentId: sid(1), name: "중복" })).body.code, "ALREADY_ON_ROSTER");
    // 메일 없이 학번과 이름만으로 넣는다
    assert.equal((await edit(d, { op: "ADD", studentId: sid(9), name: " 새사람 ", category: "G" })).body.electorate, 3);
    assert.equal((await edit(d, { op: "UPDATE", entryId: await idOf(d, sid(1)), name: "가나다라", category: "" })).status, 200);
    assert.equal((await edit(d, { op: "UPDATE", entryId: "nope", name: "x" })).status, 404);
    assert.equal((await edit(d, { op: "REMOVE", entryId: await idOf(d, sid(2)) })).body.electorate, 2);
    assert.deepEqual((await entries(d)).map((x) => [x.studentId, x.name, x.email, x.category, x.source]), [
      [sid(1), "가나다라", null, null, "MANUAL"], [sid(9), "새사람", null, "G", "MANUAL"],
    ]);

    const page = await list(d, `?q=${encodeURIComponent("새사")}`);
    assert.deepEqual({ snapshot: page.body.snapshot, electorate: page.body.electorate, total: page.body.total }, { snapshot: true, electorate: 2, total: 1 });
    assert.deepEqual(page.body.rows.map((r: { studentId: string; name: string; source: string; excluded: boolean }) => [r.studentId, r.name, r.source, r.excluded]), [[sid(9), "새사람", "MANUAL", false]]);
    assert.equal((await list(d, "?limit=1&offset=1")).body.rows[0].studentId, sid(9));

    await freeze(ctx, org, d);
    const e = await row(d);
    assert.equal(e.rosterHash, await hashOf(d));
    assert.equal((await ctx.call("GET", `/elections/${d.electionId}/admin`, { token: t })).body.electorate, 2);
    assert.deepEqual((await entries(d)).map((x) => x.studentId), [sid(1), sid(9)]);
  });

  it("초안: 명단이나 분류 조건을 바꾸면 미리 뜬 명부를 버리고, 비운 명부로는 확정할 수 없다", async () => {
    const d = await setupDraft(ctx, org, { members, trustees: 2 });
    await edit(d, { op: "RETAKE" });
    assert.equal((await entries(d)).length, 4);
    assert.equal((await ctx.call("PATCH", `/elections/${d.electionId}`, { token: t, body: { title: "제목만" } })).status, 200);
    assert.equal((await entries(d)).length, 4, "다른 설정을 고쳐도 명부는 그대로");
    assert.equal((await ctx.call("PATCH", `/elections/${d.electionId}`, { token: t, body: { categoryFilter: "I" } })).status, 200);
    assert.deepEqual({ n: (await entries(d)).length, taken: (await row(d)).electorateTakenAt }, { n: 0, taken: null });
    assert.equal((await list(d)).body.snapshot, false);

    // 비우려면 선거 제목을 정확히 적어야 한다
    assert.equal((await edit(d, { op: "CLEAR", title: "아무 말" })).body.code, "TITLE_MISMATCH");
    assert.equal((await edit(d, { op: "CLEAR", title: "제목만" })).body.electorate, 0);
    assert.equal((await list(d)).body.snapshot, true);
    await assert.rejects(freeze(ctx, org, d), /EMPTY_ELECTORATE/);
    // 빈 명부에 한 명씩 넣어 만들 수도 있다
    assert.equal((await edit(d, { op: "ADD", studentId: sid(5), name: "혼자" })).body.electorate, 1);
  });

  it("확정 뒤 투표 시작 전: 사유를 받고, 명부 해시와 투표율 분모가 함께 바뀌며, 감사에는 이름과 학번이 남지 않는다", async () => {
    const { d, E } = await frozen({ turnoutVisibility: "PUBLIC", turnoutRefreshMin: 10 });
    const was = (await row(d)).rosterHash;
    assert.equal(was, await hashOf(d));
    // 투표율을 한 번 계산해 둔다(분모 4)
    await ctx.prisma.turnoutSnapshot.create({ data: { electionId: d.electionId, electorate: 4, voted: 0, computedAt: ctx.clock.now() } });

    const reviewer = await member(ctx, org, 720, "ELIGIBILITY_REVIEWER");
    const observer = await member(ctx, org, 721, "OBSERVER");
    assert.equal((await edit(d, { op: "ADD", studentId: sid(9), name: "새사람", reason: "x" }, reviewer.token)).status, 403);
    assert.equal((await list(d, "", observer.token)).status, 403);
    const seen = await list(d, "", reviewer.token);
    assert.deepEqual({ status: seen.status, editable: seen.body.editable }, { status: 200, editable: false });

    assert.equal((await edit(d, { op: "ADD", studentId: sid(9), name: "새사람" })).status, 400, "사유가 필요하다");
    const added = await edit(d, { op: "ADD", studentId: sid(9), name: "새사람", reason: "명단에서 빠진 재학생" });
    assert.deepEqual({ status: added.status, action: added.body.action, st: added.body.status, electorate: added.body.electorate }, { status: 200, action: null, st: "FROZEN", electorate: 5 });
    assert.equal(added.body.rosterHash, await hashOf(d));
    assert.notEqual(added.body.rosterHash, was);
    assert.equal((await row(d)).rosterHash, added.body.rosterHash);
    assert.equal((await ctx.prisma.turnoutSnapshot.findUniqueOrThrow({ where: { electionId: d.electionId } })).electorate, 5);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.electorate, 5);

    const one = await idOf(d, sid(1));
    assert.equal((await edit(d, { op: "UPDATE", entryId: one, name: "개명함", category: "I", reason: "개명" })).status, 200);
    assert.equal((await edit(d, { op: "REMOVE", entryId: await idOf(d, sid(2)), reason: "휴학" })).body.electorate, 4);
    const retaken = await edit(d, { op: "RETAKE", categoryFilter: "", reason: "명단 갱신" });
    assert.equal(retaken.body.electorate, 4, "명단의 네 명으로 되돌아간다");
    assert.deepEqual((await entries(d)).map((x) => [x.studentId, x.name]), members.map((m) => [m.studentId, m.name]));
    assert.equal((await row(d)).rosterHash, was, "같은 명부면 같은 해시");

    const log = await audits(d);
    assert.deepEqual(log.map((x) => x.action), ["electorate.add", "electorate.update", "electorate.remove", "electorate.retake"]);
    const first = log[0].detail as Record<string, unknown>;
    assert.deepEqual(
      { before: first.before, after: first.after, previousRosterHash: first.previousRosterHash, rosterHash: first.rosterHash, actionId: first.actionId },
      { before: 4, after: 5, previousRosterHash: was, rosterHash: added.body.rosterHash, actionId: null },
    );
    assert.equal((log[1].detail as { entryId: string }).entryId, one);
    const text = JSON.stringify(log.map((x) => x.detail));
    for (const secret of [sid(1), sid(2), sid(9), "새사람", "개명함", "가나다", "휴학"]) assert.ok(!text.includes(secret), secret);
  });

  it("명부를 비운 선거는 시작 시각이 지나도 열리지 않고, 사람이 생기면 열린다. 열린 뒤에는 고칠 수 없다", async () => {
    const { d, election, E } = await frozen();
    assert.equal((await edit(d, { op: "CLEAR", reason: "명부 오류" })).body.code, "TITLE_MISMATCH");
    const cleared = await edit(d, { op: "CLEAR", title: "제16대 G하우스장 선거", reason: "명부를 잘못 올림" });
    assert.deepEqual({ electorate: cleared.body.electorate, status: cleared.body.status }, { electorate: 0, status: "FROZEN" });
    assert.equal((await row(d)).electorateEmpty, true);
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.electorateEmpty, true);

    ctx.clock.set(new Date(Date.now() + 2 * HOUR));
    const voter = await ctx.login(sid(1));
    assert.equal((await ctx.call("GET", `${E}/admin`, { token: t })).body.status, "FROZEN", "시작 시각이 지났지만 열리지 않았다");
    assert.equal((await obtainToken(ctx, election, voter.token)).res.status, 403);

    // 명부가 다시 생기면 바로 열린다
    const back = await edit(d, { op: "RETAKE", reason: "명부를 다시 가져옴" });
    assert.deepEqual({ electorate: back.body.electorate, status: back.body.status }, { electorate: 4, status: "OPEN" });
    assert.equal((await row(d)).electorateEmpty, false);

    // 열린 뒤에는 어떤 수정도 받지 않는다 (추가는 이의신청으로, 제외는 선거인 제외로)
    const hash = (await row(d)).rosterHash;
    for (const body of [
      { op: "ADD", studentId: sid(9), name: "늦은사람", reason: "x" }, { op: "UPDATE", entryId: await idOf(d, sid(1)), name: "x", reason: "x" },
      { op: "REMOVE", entryId: await idOf(d, sid(2)), reason: "x" }, { op: "RETAKE", reason: "x" }, { op: "CLEAR", title: "제16대 G하우스장 선거", reason: "x" },
    ]) {
      const r = await edit(d, body);
      assert.deepEqual({ status: r.status, code: r.body.code }, { status: 409, code: "ELECTORATE_LOCKED" }, body.op);
    }
    const locked = await list(d);
    assert.deepEqual({ editable: locked.body.editable, lockedReason: locked.body.lockedReason, electorate: locked.body.electorate }, { editable: false, lockedReason: "OPENED", electorate: 4 });
    assert.equal((await obtainToken(ctx, election, voter.token)).res.status, 200);
    assert.equal((await row(d)).rosterHash, hash);
    assert.equal((await ctx.call("POST", `${E}/electorate/exclude`, { token: t, body: { studentId: sid(2), reason: "휴학" } })).status, 200, "제외는 기존 경로로 계속 된다");
    ctx.clock.set(new Date());
  });

  it("투표권이 한 장이라도 나간 선거의 명부는 고칠 수 없다", async () => {
    const { d } = await frozen();
    await ctx.prisma.electorateEntry.update({ where: { id: await idOf(d, sid(3)) }, data: { tokenIssuedAt: new Date() } });
    const r = await edit(d, { op: "REMOVE", entryId: await idOf(d, sid(1)), reason: "x" });
    assert.deepEqual({ status: r.status, code: r.body.code }, { status: 409, code: "TOKENS_ISSUED" });
    assert.equal((await list(d)).body.lockedReason, "TOKENS_ISSUED");
    assert.equal((await entries(d)).length, 4);
  });

  it("다자 승인: 확정한 선거의 명부 수정은 다른 관리자가 승인해야 실행되고, 심사 권한만으로는 승인할 수 없다", async () => {
    const other = await member(ctx, org, 730);
    const reviewer = await member(ctx, org, 731, "ELIGIBILITY_REVIEWER");
    const { d, E } = await frozen({ approvalRules: { ROSTER_CHANGE_AFTER_FREEZE: 2, countProposer: true } });
    assert.equal((await list(d)).body.requiredApprovals, 1);

    const p = await edit(d, { op: "ADD", studentId: sid(9), name: "새사람", category: "G", reason: "명단 누락" });
    assert.equal(p.status, 200);
    assert.equal(p.body.electorate, undefined);
    assert.deepEqual(
      { kind: p.body.action.kind, st: p.body.action.status, need: p.body.action.requiredApprovals, change: p.body.action.change },
      { kind: "ROSTER_CHANGE_AFTER_FREEZE", st: "PENDING", need: 1, change: { op: "ADD", studentId: sid(9), name: "새사람", category: "G", was: null, rosterLabel: null, categoryFilter: null } },
    );
    assert.equal((await entries(d)).length, 4, "아직 바뀌지 않았다");
    // 사람마다 따로 요청하므로 여러 건이 함께 기다릴 수 있다
    const q = await edit(d, { op: "UPDATE", entryId: await idOf(d, sid(1)), name: "개명함", reason: "개명" });
    assert.deepEqual(q.body.action.change, { op: "UPDATE", studentId: sid(1), name: "개명함", category: null, was: { name: "가나다", category: "G" }, rosterLabel: null, categoryFilter: null });
    const r = await edit(d, { op: "REMOVE", entryId: await idOf(d, sid(2)), reason: "휴학" });
    assert.deepEqual({ op: r.body.action.change.op, studentId: r.body.action.change.studentId, name: r.body.action.change.name }, { op: "REMOVE", studentId: sid(2), name: "라마바" });

    const own = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: t, body: {} });
    assert.equal(own.body.code, "SELF_APPROVAL");
    assert.equal((await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: reviewer.token, body: {} })).status, 403);
    const inbox = await ctx.call("GET", "/pending-actions", { token: reviewer.token });
    assert.ok(inbox.body.every((x: { canDecide: boolean }) => !x.canDecide), "심사 담당은 명부 수정을 승인할 수 없다");
    assert.equal((await ctx.call("GET", `${E}/actions`, { token: other.token })).body.filter((x: { canDecide: boolean }) => x.canDecide).length, 3);

    const done = await ctx.call("POST", `${E}/actions/${p.body.action.id}/approve`, { token: other.token, body: {} });
    assert.deepEqual({ st: done.body.action.status, electorate: done.body.electorate }, { st: "EXECUTED", electorate: 5 });
    assert.equal((await row(d)).rosterHash, await hashOf(d));
    assert.equal((await ctx.call("POST", `${E}/actions/${r.body.action.id}/reject`, { token: other.token, body: { note: "근거 부족" } })).body.action.status, "REJECTED");
    // 승인을 기다리는 사이 투표가 시작되면 승인할 수 없다
    ctx.clock.set(new Date(Date.now() + 2 * HOUR));
    const late = await ctx.call("POST", `${E}/actions/${q.body.action.id}/approve`, { token: other.token, body: {} });
    assert.deepEqual({ status: late.status, code: late.body.code }, { status: 409, code: "ELECTORATE_LOCKED" });
    ctx.clock.set(new Date());

    const log = await audits(d);
    assert.deepEqual(log.map((x) => x.action), ["electorate.add"]);
    const detail = log[0].detail as { actionId: string; approverIds: string[] };
    assert.deepEqual({ actor: log[0].actorId, actionId: detail.actionId, approverIds: detail.approverIds }, { actor: org.orgAdmin.id, actionId: p.body.action.id, approverIds: [other.id] });
    const proposals = await ctx.prisma.auditLog.findMany({ where: { resourceId: d.electionId, action: "action.propose" } });
    assert.ok(!JSON.stringify(proposals.map((x) => x.detail)).includes(sid(9)));
  });

  it("투표가 열리는 순간과 겹쳐도 명부와 해시, 투표권이 어긋나지 않는다", async () => {
    const { d, election } = await frozen();
    const voters = await Promise.all([1, 2, 3, 4].map((n) => ctx.login(sid(n))));
    // 시작 0.3초 전부터 명부를 계속 고치면서, 동시에 선거인들이 투표권을 받으려 한다
    const opensAt = (await row(d)).opensAt;
    ctx.clock.set(new Date(opensAt.getTime() - 300));
    const results: { kind: string; status: number; code?: string; at: number }[] = [];
    let stop = false;
    const editor = async (k: number) => {
      for (let i = 0; !stop && i < 200; i++) {
        const studentId = sid(100 + k * 10 + (i % 5));
        const existing = await ctx.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId: d.electionId, studentId } } });
        const r = existing
          ? await edit(d, { op: "REMOVE", entryId: existing.id, reason: "경합 시험" })
          : await edit(d, { op: "ADD", studentId, name: `추가${k}${i}`, reason: "경합 시험" });
        results.push({ kind: "edit", status: r.status, code: r.body.code, at: Date.now() });
      }
    };
    const removeVoter = async () => {
      // 투표하려는 사람을 명부에서 지우려는 시도
      for (let i = 0; !stop && i < 200; i++) {
        const existing = await ctx.prisma.electorateEntry.findUnique({ where: { electionId_studentId: { electionId: d.electionId, studentId: sid(4) } } });
        if (!existing) break;
        const r = await edit(d, { op: "REMOVE", entryId: existing.id, reason: "경합 시험" });
        results.push({ kind: "remove4", status: r.status, code: r.body.code, at: Date.now() });
        if (r.status === 200) break;
        await new Promise((ok) => setTimeout(ok, 5));
      }
    };
    const issued: number[] = [];
    const voter = async (n: number) => {
      for (let i = 0; i < 400; i++) {
        const r = await obtainToken(ctx, election, voters[n - 1].token);
        if (r.res.status === 200) return void issued.push(n);
        if (r.res.status === 403) return; // 명부에서 지워졌다
        await new Promise((ok) => setTimeout(ok, 5));
      }
    };
    const editors = [editor(1), editor(2), new Promise<void>((ok) => setTimeout(ok, 280)).then(removeVoter)];
    await Promise.all([1, 2, 3, 4].map(voter));
    await new Promise((ok) => setTimeout(ok, 100));
    stop = true;
    await Promise.all(editors);

    const rows = await entries(d);
    const e = await row(d);
    // 1. 투표권을 받은 사람은 모두 명부에 남아 있다
    for (const n of issued) assert.ok(rows.find((x) => x.studentId === sid(n))?.tokenIssuedAt, `선거인 ${n}`);
    assert.ok(issued.length >= 3, "지워지지 않은 선거인은 투표권을 받았다");
    // 2. 4번 선거인: 지워졌거나 투표권을 받았거나 둘 중 하나뿐이다
    const four = rows.find((x) => x.studentId === sid(4));
    const removed4 = results.some((x) => x.kind === "remove4" && x.status === 200);
    assert.equal(removed4, !four, "삭제 성공과 명부의 상태가 일치한다");
    assert.equal(issued.includes(4), !!four?.tokenIssuedAt);
    assert.ok(!(removed4 && issued.includes(4)), "지워진 사람에게 투표권이 나가지 않았다");
    // 3. 공개된 해시는 지금 명부의 해시다: 투표권이 나간 뒤에 끼어든 수정이 없다
    assert.equal(e.rosterHash, contentHash(rows));
    // 4. 첫 투표권이 나간 뒤의 수정은 모두 거부됐다
    const last = results.filter((x) => x.kind === "edit").at(-1)!;
    assert.deepEqual({ status: last.status, locked: ["ELECTORATE_LOCKED", "TOKENS_ISSUED"].includes(last.code ?? "") }, { status: 409, locked: true });
    assert.ok(results.some((x) => x.status === 200), "열리기 전의 수정은 실행됐다");
    for (const x of results) assert.ok(x.status === 200 || x.status === 409 || x.status === 404, `${x.kind} ${x.status} ${x.code}`);
    ctx.clock.set(new Date());
  });
});
