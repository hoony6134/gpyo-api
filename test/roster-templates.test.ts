import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import * as XLSX from "xlsx";
import { categoryCounts, diffMembers, type Member, summaryText, tableFromFile, validateRows } from "../src/rosters/roster-parser.js";
import { detectTemplate, readFile, readTable, readText, type Table } from "../src/rosters/templates.js";
import { type Ctx, type Org, setupOrg, sid, startApp } from "./helpers.js";

const UNDERGRAD = /^20\d{2}5\d{3}$/;

/**
 * 지어낸 호실배정표. 실제 양식과 같은 모양이다: 머리글의 "거주현황"은 네 칸(E~H)에 걸쳐 병합되어 있고,
 * 한 행이 호실 하나, 거주자 칸마다 "이름(학번)". 이름과 학번은 모두 가짜다.
 */
const HEADER = ["동", "호실", "인실", "G/I/S/T", "거주현황", "", "", "", "제한"];
const housingRows = (): unknown[][] => [
  ["A동", "G315호", "2인실", "G", `김지스트(${sid(1)})`, `이지스트(${sid(2)})`, "", "", "사용가능"],
  ["A동", "G316호", "2인실", "G", "", "", "", "", "사용가능"], // 빈 방
  ["A동", "I201호", "3인실", "I", `박지스트(${sid(3)})`, `최지스트 ( ${sid(4)} )`, `정지스트（${sid(5)}）`, "", "사용가능"], // 3인실, 띄어쓰기, 전각 괄호
  ["B동", "S101호", "1인실", "S", `강지스트(${sid(6)}) 휴학 예정`, "", "", "", "기타"], // 뒤에 붙은 메모
  ["B동", "T402호", "2인실", "T", `조지스트(${sid(7)})`, "윤지스트 20255008", "", "", "사용가능"], // 형식이 틀린 칸
  ["C동", "102-1호", "2인실", "", `장지스트(${sid(9)})`, `임지스트(${sid(10)})`, "", "", "사용가능"], // C동은 하우스 칸이 비어 있다
  ["C동", "103-2호", "1인실", "", "", "", "", "", "기타"],
  ["B동", "S102호", "2인실", "", `한지스트(${sid(11)})`, "", "", "", "사용가능"], // C동이 아닌데 하우스가 비었다
  ["A동", "G317호", "2인실", "G", `김지스트(${sid(1)})`, `대학원생(20251001)`, "", "", "사용가능"], // 다른 방에 같은 학번, 학부생이 아닌 학번
];
const housingTable = (): Table => [["2026-2 호실배정표"], [], HEADER, ...housingRows()];

/** 병합된 머리글이 있는 워크북 */
function housingWorkbook(bookType: "biff8" | "xlsx"): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ...housingRows()]);
  ws["!merges"] = [{ s: { r: 0, c: 4 }, e: { r: 0, c: 7 } }];
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "호실배정");
  return XLSX.write(wb, { type: "buffer", bookType });
}

const expectedMembers: Member[] = [
  { studentId: sid(1), name: "김지스트", email: null, category: "G" },
  { studentId: sid(2), name: "이지스트", email: null, category: "G" },
  { studentId: sid(3), name: "박지스트", email: null, category: "I" },
  { studentId: sid(4), name: "최지스트", email: null, category: "I" },
  { studentId: sid(5), name: "정지스트", email: null, category: "I" },
  { studentId: sid(6), name: "강지스트", email: null, category: "S" },
  { studentId: sid(7), name: "조지스트", email: null, category: "T" },
  { studentId: sid(9), name: "장지스트", email: null, category: "C" },
  { studentId: sid(10), name: "임지스트", email: null, category: "C" },
];

describe("명단 양식", () => {
  it("머리글을 보고 양식을 알아낸다", () => {
    assert.equal(detectTemplate(housingTable()), "housing");
    assert.equal(detectTemplate([["제목"], ["Student ID", "Name"], [sid(1), "김지스트"]]), "standard");
    assert.equal(detectTemplate([["이름", "메일"], ["김지스트", "a@gist.ac.kr"]]), null);
  });

  it("하우스 거주자 양식: 거주자 칸마다 한 명, 분류는 하우스, 동과 호실은 남기지 않는다", () => {
    const read = readTable(housingTable());
    assert.equal(read.template, "housing");
    assert.equal(read.detected, "housing");
    assert.equal(read.rooms, 9, "빈 방도 읽은 호실로 센다");
    const { members, rejected } = validateRows(read.rows, UNDERGRAD);
    assert.deepEqual(members, expectedMembers);
    for (const m of members) assert.deepEqual(Object.keys(m).sort(), ["category", "email", "name", "studentId"]);
    assert.ok(!/[ABC]동|호/.test(JSON.stringify(members)), "동·호실은 명단에 들어가지 않는다");

    const all = [...read.rejected, ...rejected].sort((a, b) => a.row - b.row);
    assert.deepEqual(all.map((r) => [r.row, r.label, r.reason]), [
      [8, "B동 T402호", "INVALID_RESIDENT"],
      [11, "B동 S102호", "MISSING_HOUSE"],
      [12, "A동 G317호", "DUPLICATE_STUDENT_ID"],
      [12, "A동 G317호", "INVALID_STUDENT_ID"],
    ]);
    assert.equal(all[0].message, "B동 T402호: 거주자 칸을 읽을 수 없습니다. '이름(학번)' 형식인지 확인해 주세요.");
    assert.ok(!JSON.stringify(all).includes("윤지스트"), "틀린 칸의 내용은 사유에 옮겨 적지 않는다");
    assert.deepEqual(categoryCounts(members), [
      { category: "C", count: 2 }, { category: "G", count: 2 }, { category: "I", count: 3 }, { category: "S", count: 1 }, { category: "T", count: 1 },
    ]);
  });

  it("거주자 칸의 수가 달라도, 열의 순서가 달라도 머리글로 찾는다", () => {
    const table: Table = [
      ["제한", "호실", "거주현황", "", "", "", "", "동", "하우스"],
      ["사용가능", "G101호", `김지스트(${sid(1)})`, `이지스트(${sid(2)})`, `박지스트(${sid(3)})`, `최지스트(${sid(4)})`, `정지스트(${sid(5)})`, "A동", "g"],
    ];
    const read = readTable(table);
    assert.equal(read.rows.length, 5);
    assert.ok(read.rows.every((r) => r.category === "G" && r.label === "A동 G101호"));
    // 거주현황이 마지막 머리글이면 행의 끝까지가 거주자 칸이다
    const tail = readTable([["동", "호실", "G/I/S/T", "거주현황"], ["C동", "101-1호", "", `김지스트(${sid(1)})`, `이지스트(${sid(2)})`]]);
    assert.deepEqual(tail.rows.map((r) => [r.studentId, r.category]), [[sid(1), "C"], [sid(2), "C"]]);
  });

  it("엑셀에서 복사해 붙여 넣은 글(탭으로 나뉜 표)도 읽는다", () => {
    const text = [HEADER, ...housingRows()].map((r) => r.join("\t")).join("\r\n");
    const read = readText(text);
    assert.equal(read.template, "housing");
    assert.deepEqual(validateRows(read.rows, UNDERGRAD).members, expectedMembers);
    const plain = readText(`학번\t이름\t분류\n${sid(1)}\t김지스트\tG\n`);
    assert.equal(plain.template, "standard");
    assert.deepEqual(validateRows(plain.rows, UNDERGRAD).members, [{ studentId: sid(1), name: "김지스트", email: null, category: "G" }]);
  });

  it("xls 와 xlsx 로 쓰고 다시 읽어도 병합된 머리글을 따라간다", () => {
    for (const [bookType, name] of [["biff8", "호실배정표.xls"], ["xlsx", "호실배정표.xlsx"]] as const) {
      const bytes = housingWorkbook(bookType);
      assert.deepEqual((tableFromFile(bytes, name)[0] as unknown[]).slice(4, 9), ["거주현황", "", "", "", "제한"], name);
      const read = readFile(bytes, name);
      assert.equal(read.template, "housing", name);
      assert.equal(read.rooms, 9, name);
      assert.deepEqual(validateRows(read.rows, UNDERGRAD).members, expectedMembers, name);
    }
  });

  it("긴 칸 하나로 서버를 붙잡아 둘 수 없다: 길이를 먼저 보고, 정규식은 되돌아가지 않는다", () => {
    const within = (ms: number, f: () => void, what: string) => {
      const t = performance.now();
      f();
      assert.ok(performance.now() - t < ms, `${what}: ${Math.round(performance.now() - t)}ms`);
    };
    // 예전 정규식은 이 입력들에서 길이의 제곱만큼 걸렸다(20만 자에 수십 초)
    for (const email of ["a@" + ".".repeat(200_000) + "@", "a@" + "b.".repeat(100_000), "a".repeat(200_000) + "@b.c"]) {
      within(500, () => {
        const r = validateRows([{ row: 1, studentId: sid(1), name: "김지스트", email }], UNDERGRAD);
        assert.deepEqual(r.rejected.map((x) => x.reason), ["INVALID_EMAIL"]);
      }, "메일");
    }
    for (const text of ["a" + " ".repeat(200_000) + "b", "a" + "(".repeat(200_000), "a" + " (".repeat(100_000) + sid(1) + ")"]) {
      within(500, () => {
        const read = readText(`호실\t거주현황\nG101\t${text}\n`);
        assert.deepEqual(read.rejected.map((x) => x.reason), ["INVALID_RESIDENT"]);
        assert.equal(read.rows.length, 0);
      }, "거주자 칸");
    }
    within(500, () => {
      const r = validateRows([{ row: 1, studentId: "2".repeat(200_000), name: "김지스트" }], UNDERGRAD);
      assert.deepEqual(r.rejected.map((x) => x.reason), ["INVALID_STUDENT_ID"]);
    }, "학번");
    // 받는 주소와 받지 않는 주소
    const ok = (email: string) => validateRows([{ row: 1, studentId: sid(1), name: "김지스트", email }], UNDERGRAD).members.length === 1;
    for (const email of ["a@gm.gist.ac.kr", "first.last+tag@gist.ac.kr", "A@B.KR"]) assert.equal(ok(email), true, email);
    for (const email of ["a@b", "a@b..kr", "a@.b.kr", "a@b.kr.", "a@@b.kr", "a b@c.kr", "@b.kr", "a".repeat(250) + "@b.kr"]) assert.equal(ok(email), false, email);
    // 이름 안의 괄호와 긴 메모는 전처럼 받는다
    const memo = readText(`호실\tG/I/S/T\t거주현황\nG101\tG\t김지스트(Kim) (${sid(1)}) ${"메모 ".repeat(40)}\n`);
    assert.deepEqual(memo.rows.map((x) => [x.studentId, x.name]), [[sid(1), "김지스트(Kim)"]]);
    // 분류도 이름처럼 100자까지만 남긴다
    assert.equal(validateRows([{ row: 1, studentId: sid(1), name: "김지스트", category: "G".repeat(5000) }], UNDERGRAD).members[0].category?.length, 100);
  });

  it("표의 크기는 읽기 전에 확인한다: 파일이 적어 둔 범위는 믿지 않는다", () => {
    const book = (ws: XLSX.WorkSheet, bookType: "xlsx" | "biff8" = "xlsx"): Uint8Array => {
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, "명단");
      return XLSX.write(wb, { type: "buffer", bookType });
    };
    const tooLarge = (e: { code: string }) => e.code === "ROSTER_TOO_LARGE";
    // 칸은 넷인데 300행 × 16,384열이라고 적어 둔 파일(더 크게 적을 수도 있다): 값이 든 칸까지만 읽는다
    const lying = XLSX.utils.aoa_to_sheet([["학번", "이름"], [sid(1), "김지스트"]]);
    lying["!ref"] = "A1:XFD300";
    assert.deepEqual(tableFromFile(book(lying), "a.xlsx"), [["학번", "이름"], [sid(1), "김지스트"]]);
    // 값이 실제로 먼 칸에 있으면 거절한다 (열이 너무 많다 / 행이 너무 많다 / 칸이 너무 많다)
    const wide = XLSX.utils.aoa_to_sheet([["학번", "이름"], [sid(1), "김지스트"]]);
    XLSX.utils.sheet_add_aoa(wide, [["x"]], { origin: "CV2" });
    assert.throws(() => tableFromFile(book(wide), "a.xlsx"), tooLarge);
    const tall = XLSX.utils.aoa_to_sheet([["학번", "이름"], [sid(1), "김지스트"]]);
    XLSX.utils.sheet_add_aoa(tall, [["x"]], { origin: "A30000" });
    assert.throws(() => tableFromFile(book(tall), "a.xlsx"), tooLarge);
    assert.throws(() => tableFromFile(book(tall, "biff8"), "a.xls"), tooLarge);
    const big = XLSX.utils.aoa_to_sheet([["학번", "이름"], [sid(1), "김지스트"]]);
    XLSX.utils.sheet_add_aoa(big, [["x"]], { origin: "BL19000" });
    assert.throws(() => tableFromFile(book(big), "a.xlsx"), tooLarge);
    // 빈 시트는 빈 표
    assert.deepEqual(tableFromFile(book(XLSX.utils.aoa_to_sheet([])), "a.xlsx"), []);
    // csv 와 붙여 넣은 글도 행 수를 먼저 본다
    const lines = "학번,이름\n" + `${sid(1)},김지스트\n`.repeat(20_011);
    assert.throws(() => tableFromFile(Buffer.from(lines), "a.csv"), tooLarge);
    assert.throws(() => readText(lines), tooLarge);
    assert.equal(tableFromFile(Buffer.from("학번,이름\n" + `${sid(1)},김지스트\n`.repeat(20_000)), "a.csv").length, 20_001);
  });

  it("고른 양식의 머리글이 없으면 맞아 보이는 양식을 알려 준다", () => {
    assert.throws(() => readTable(housingTable(), "standard"), (e: { code: string; extra: unknown }) => e.code === "ROSTER_HEADER_NOT_FOUND" && JSON.stringify(e.extra) === '{"detected":"housing"}');
    assert.throws(() => readTable([["학번", "이름"], [sid(1), "김지스트"]], "housing"), (e: { code: string; extra: unknown; message: string }) =>
      e.code === "ROSTER_HEADER_NOT_FOUND" && JSON.stringify(e.extra) === '{"detected":"standard"}' && /하우스 거주자 양식/.test(e.message));
    assert.throws(() => readTable([["이름"], ["김지스트"]]), (e: { code: string }) => e.code === "ROSTER_HEADER_NOT_FOUND");
  });

  it("메일 열 없이 다시 올리면 '바뀜'이 아니라 '메일이 지워짐'으로 센다", () => {
    const prev: Member[] = [
      { studentId: sid(1), name: "김지스트", email: "one@gm.gist.ac.kr", category: "G" },
      { studentId: sid(2), name: "이지스트", email: "two@gm.gist.ac.kr", category: "I" },
      { studentId: sid(3), name: "박지스트", email: null, category: "G" },
      { studentId: sid(4), name: "최지스트", email: "four@gm.gist.ac.kr", category: "T" },
    ];
    const noEmail = prev.map((m) => ({ ...m, email: null }));
    const c = diffMembers(prev, noEmail);
    assert.deepEqual(c, { added: 0, removed: 0, changed: 0, emailCleared: 3 });
    assert.equal(summaryText(c), "+0, −0, 메일 −3");
    // 메일이 없던 명단을 메일 없이 다시 올리면 아무것도 바뀌지 않는다
    assert.deepEqual(diffMembers(noEmail, noEmail), { added: 0, removed: 0, changed: 0, emailCleared: 0 });
    assert.equal(summaryText(diffMembers(noEmail, noEmail)), "+0, −0");
    // 이름·분류가 함께 바뀌었으면 '바뀜', 메일이 새로 생기거나 다른 주소가 되어도 '바뀜'
    const mixed = [{ ...noEmail[0], category: "S" }, { ...prev[1], email: "new@gm.gist.ac.kr" }, { ...prev[2], email: "three@gm.gist.ac.kr" }, noEmail[3]];
    assert.deepEqual(diffMembers(prev, mixed), { added: 0, removed: 0, changed: 3, emailCleared: 1 });
  });
});

describe("양식을 골라 명단 올리기", () => {
  let ctx: Ctx;
  let org: Org;
  let groupId: string;
  const t = () => org.orgAdmin.token;
  const form = (bytes: Uint8Array, name: string, template?: string) => {
    const f = new FormData();
    f.append("file", new Blob([bytes]), name);
    if (template) f.append("template", template);
    return f;
  };
  before(async () => {
    ctx = await startApp();
    org = await setupOrg(ctx);
    groupId = (await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t(), body: { name: "2026-2 하우스 거주자" } })).body.id;
  });
  after(() => ctx.close());

  it("호실배정표 xls: 미리 보기에 양식·호실 수·하우스별 인원·거부된 칸이 나오고, 저장하면 학번·이름·하우스만 남는다", async () => {
    const xls = housingWorkbook("biff8");
    const dry = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), form: form(xls, "호실배정표.xls") });
    assert.equal(dry.status, 201, JSON.stringify(dry.body));
    assert.equal(dry.body.template, "housing");
    assert.equal(dry.body.detected, "housing");
    assert.equal(dry.body.rooms, 9);
    assert.equal(dry.body.memberCount, 9);
    assert.deepEqual(dry.body.categories, [
      { category: "C", count: 2 }, { category: "G", count: 2 }, { category: "I", count: 3 }, { category: "S", count: 1 }, { category: "T", count: 1 },
    ]);
    assert.deepEqual(dry.body.rejected.map((r: { row: number; label: string; reason: string }) => [r.row, r.label, r.reason]), [
      [6, "B동 T402호", "INVALID_RESIDENT"], [9, "B동 S102호", "MISSING_HOUSE"], [10, "A동 G317호", "DUPLICATE_STUDENT_ID"], [10, "A동 G317호", "INVALID_STUDENT_ID"],
    ]);

    const saved = await ctx.call("POST", `/groups/${groupId}/versions?template=housing`, { token: t(), form: form(xls, "호실배정표.xls") });
    assert.equal(saved.status, 201);
    assert.equal(saved.body.contentHash, dry.body.contentHash);
    const rows = await ctx.prisma.groupMember.findMany({ where: { versionId: saved.body.versionId }, orderBy: { studentId: "asc" } });
    assert.deepEqual(rows.map((m) => ({ studentId: m.studentId, name: m.name, email: m.email, category: m.category })), expectedMembers);
    assert.ok(!/[ABC]동|\d호/.test(JSON.stringify(rows)), "동·호실은 저장하지 않는다");
    const log = await ctx.prisma.auditLog.findFirstOrThrow({ where: { action: "roster.version.create", resourceId: groupId } });
    assert.equal((log.detail as { template: string }).template, "housing");
    assert.ok(!/지스트|[ABC]동/.test(JSON.stringify(log.detail)));
    // 하우스 하나만 골라 선거를 만들 수 있다 (분류 = 하우스)
    assert.equal(await ctx.prisma.groupMember.count({ where: { versionId: saved.body.versionId, category: "C" } }), 2);
  });

  it("양식은 쿼리·본문·multipart 필드 어디로 보내도 되고, 맞지 않으면 400 과 함께 알아낸 양식을 알려 준다", async () => {
    const xls = housingWorkbook("xlsx");
    const wrong = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), form: form(xls, "호실배정표.xlsx", "standard") });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.code, "ROSTER_HEADER_NOT_FOUND");
    assert.equal(wrong.body.detected, "housing");
    const unknown = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true&template=dormitory`, { token: t(), form: form(xls, "호실배정표.xlsx") });
    assert.equal(unknown.body.code, "ROSTER_TEMPLATE_UNKNOWN");

    const text = [HEADER, ...housingRows()].map((r) => r.join("\t")).join("\n");
    const pasted = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), body: { text, template: "housing" } });
    assert.equal(pasted.status, 201, JSON.stringify(pasted.body));
    assert.equal(pasted.body.template, "housing");
    assert.equal(pasted.body.summary, "+0, −0", "파일로 올린 것과 같은 명단이다");
    const noHeader = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), body: { text: housingRows().map((r) => r.join("\t")).join("\n"), template: "housing" } });
    assert.equal(noHeader.body.code, "ROSTER_HEADER_NOT_FOUND");
    assert.equal((await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), body: { text: "  " } })).body.code, "ROSTER_EMPTY");

    // JSON 행은 기본 양식이고 알아낸 양식이 없다
    const rows = await ctx.call("POST", `/groups/${groupId}/versions?dryRun=true`, { token: t(), body: { rows: [{ studentId: sid(1), name: "김지스트" }] } });
    assert.equal(rows.body.template, "standard");
    assert.equal(rows.body.detected, null);
    assert.equal(rows.body.rooms, null);
    assert.deepEqual(rows.body.categories, [{ category: null, count: 1 }]);
  });

  it("메일이 있던 명단을 메일 열 없이 다시 올리면 미리 보기가 그 사실을 따로 알려 준다", async () => {
    const g = (await ctx.call("POST", `/orgs/${org.orgId}/groups`, { token: t(), body: { name: "메일이 있던 명단" } })).body.id;
    const csv = (lines: string[]) => new TextEncoder().encode(lines.join("\n"));
    const v1 = await ctx.call("POST", `/groups/${g}/versions`, { token: t(), form: form(csv(["학번,이름,메일,분류", `${sid(1)},김지스트,one@gm.gist.ac.kr,G`, `${sid(2)},이지스트,two@gm.gist.ac.kr,I`, `${sid(3)},박지스트,,G`]), "v1.csv") });
    assert.equal(v1.status, 201);
    const v2 = await ctx.call("POST", `/groups/${g}/versions?dryRun=true`, { token: t(), form: form(csv(["학번,이름,분류", `${sid(1)},김지스트,G`, `${sid(2)},이지스트,I`, `${sid(3)},박지스트,G`]), "v2.csv") });
    assert.equal(v2.status, 201);
    assert.deepEqual(v2.body.changes, { added: 0, removed: 0, changed: 0, emailCleared: 2 });
    assert.equal(v2.body.summary, "+0, −0, 메일 −2");
    assert.notEqual(v2.body.contentHash, v1.body.contentHash, "메일이 지워지는 것은 실제 변경이다");
  });
});
