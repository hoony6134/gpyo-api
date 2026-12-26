// 명단 파일(csv / xls / xlsx)과 JSON 행을 읽고 검증한다. DB 를 쓰지 않는 순수 함수만 둔다.
import iconv from "iconv-lite";
import Papa from "papaparse";
import * as XLSX from "xlsx";
import { sha256Hex } from "../common/canonical.js";
import { badRequest } from "../common/errors.js";

/** label 은 그 행이 어디서 왔는지 알려 주는 말(예: 호실). 거부 사유에만 쓰고 저장하지 않는다. */
export type RawRow = { row: number; label?: string; studentId: unknown; name: unknown; email?: unknown; category?: unknown };
export type Member = { studentId: string; name: string; email: string | null; category: string | null };
export const REJECT_REASONS = [
  "MISSING_STUDENT_ID", "INVALID_STUDENT_ID", "MISSING_NAME", "INVALID_EMAIL", "DUPLICATE_STUDENT_ID", "INVALID_RESIDENT", "MISSING_HOUSE",
] as const;
export type RejectReason = (typeof REJECT_REASONS)[number];
export type Rejected = { row: number; label?: string; reason: RejectReason; message: string };

const MESSAGES: Record<RejectReason, string> = {
  MISSING_STUDENT_ID: "학번이 비어 있습니다.",
  INVALID_STUDENT_ID: "학부생 학번 형식이 아닙니다.",
  MISSING_NAME: "이름이 비어 있습니다.",
  INVALID_EMAIL: "메일 주소 형식이 아닙니다.",
  DUPLICATE_STUDENT_ID: "같은 학번이 앞에 이미 있습니다.",
  INVALID_RESIDENT: "거주자 칸을 읽을 수 없습니다. '이름(학번)' 형식인지 확인해 주세요.",
  MISSING_HOUSE: "하우스가 비어 있습니다.",
};

/** 거부 한 건. label 이 있으면 사유 앞에 붙인다(예: "A동 G315호: …"). 칸의 내용은 사유에 옮겨 적지 않는다. */
export const rejection = (row: number, reason: RejectReason, label?: string): Rejected => ({
  row, ...(label ? { label } : {}), reason, message: label ? `${label}: ${MESSAGES[reason]}` : MESSAGES[reason],
});

// 정규식은 길이를 먼저 확인한 값에만 쓰고, 되돌아가며 다시 읽을 여지가 없는 모양으로 둔다
// (칸 하나가 수십 KB 일 때 걸리는 시간이 길이의 제곱으로 늘지 않도록).
const MAX_EMAIL = 254;
const MAX_STUDENT_ID = 32;
const MAX_TEXT = 100; // 이름·분류는 이 길이까지만 저장한다
/** 받는 주소: 골뱅이 하나, 그 뒤는 점으로 나뉜 두 마디 이상. 마디가 비면(연속한 점, 맨 앞·맨 뒤의 점) 받지 않는다. */
const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
export const MAX_ROWS = 20_000;
/** 표(머리글 포함)의 크기 상한. 행으로 바꾸기 전에 확인한다. */
export const MAX_TABLE_ROWS = MAX_ROWS + 10;
export const MAX_TABLE_COLS = 64;
export const MAX_TABLE_CELLS = 500_000;
const tooLarge = () => badRequest(`한 번에 ${MAX_ROWS}행, ${MAX_TABLE_COLS}열까지만 올릴 수 있습니다.`, "ROSTER_TOO_LARGE");

/** UTF-8 로 읽히면 UTF-8, 아니면 CP949(한글 엑셀이 저장하는 csv) 로 읽는다. */
export function decodeText(buf: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    text = iconv.decode(Buffer.from(buf), "cp949");
  }
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export const cell = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());

/** csv·붙여 넣은 글을 표로 읽는다. 상한보다 한 행만 더 읽고, 넘으면 거절한다. */
export function tableFromCsv(text: string): unknown[][] {
  const rows = Papa.parse<string[]>(text, { skipEmptyLines: "greedy", preview: MAX_TABLE_ROWS + 1 }).data;
  if (rows.length > MAX_TABLE_ROWS) throw tooLarge();
  return rows;
}

/**
 * 시트의 범위를 실제로 값이 든 칸까지로 줄인다. 파일이 적어 둔 범위(!ref)는 믿지 않는다:
 * 칸 몇 개짜리 파일이 100만 행 × 16,384열이라고 적어 두면 sheet_to_json 이 그 빈 칸을 전부 배열로 만든다.
 * 줄인 뒤에도 상한을 넘으면 거절한다. 값이 하나도 없으면 null.
 */
function usedRange(ws: XLSX.WorkSheet): string | null {
  if (typeof ws["!ref"] !== "string") return null;
  const range = XLSX.utils.decode_range(ws["!ref"]);
  let lastRow = -1;
  let lastCol = -1;
  const dense = (ws as Record<string, unknown>)["!data"] ?? (Array.isArray(ws) ? ws : null);
  if (Array.isArray(dense)) {
    // 촘촘한(dense) 시트: 행의 배열
    dense.forEach((row: unknown, r) => {
      if (!Array.isArray(row)) return;
      lastRow = Math.max(lastRow, r);
      lastCol = Math.max(lastCol, row.length - 1);
    });
  } else {
    for (const key of Object.keys(ws)) {
      if (key.charCodeAt(0) === 0x21) continue; // "!ref" 같은 시트 속성
      const at = XLSX.utils.decode_cell(key);
      if (at.r > lastRow) lastRow = at.r;
      if (at.c > lastCol) lastCol = at.c;
    }
  }
  range.e.r = Math.min(range.e.r, lastRow);
  range.e.c = Math.min(range.e.c, lastCol);
  if (range.e.r < range.s.r || range.e.c < range.s.c) return null;
  const rows = range.e.r - range.s.r + 1;
  const cols = range.e.c - range.s.c + 1;
  if (rows > MAX_TABLE_ROWS || cols > MAX_TABLE_COLS || rows * cols > MAX_TABLE_CELLS) throw tooLarge();
  return XLSX.utils.encode_range(range);
}

export function tableFromFile(buf: Uint8Array, fileName: string): unknown[][] {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  const isOle = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (ext === "csv" && !isZip && !isOle) return tableFromCsv(decodeText(buf));
  if ((ext === "xlsx" && isZip) || (ext === "xls" && isOle)) {
    let wb: XLSX.WorkBook;
    try {
      wb = XLSX.read(buf, { type: "buffer", cellFormula: false, cellHTML: false, cellStyles: false });
    } catch {
      throw badRequest("엑셀 파일을 읽을 수 없습니다.", "ROSTER_FILE_UNREADABLE");
    }
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) throw badRequest("엑셀 파일에 시트가 없습니다.", "ROSTER_FILE_UNREADABLE");
    const range = usedRange(ws);
    if (range === null) return [];
    return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: "", blankrows: true, range });
  }
  throw badRequest("csv, xls, xlsx 파일만 올릴 수 있습니다.", "ROSTER_FILE_TYPE");
}

/** 행을 검증한다. 틀린 행은 사유와 함께 따로 돌려주고, 같은 학번은 처음 것만 받는다. */
export function validateRows(rows: RawRow[], undergrad: RegExp): { members: Member[]; rejected: Rejected[] } {
  if (rows.length > MAX_ROWS) throw badRequest(`한 번에 ${MAX_ROWS}행까지만 올릴 수 있습니다.`, "ROSTER_TOO_LARGE");
  const members: Member[] = [];
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  const reject = (r: RawRow, reason: RejectReason) => rejected.push(rejection(r.row, reason, r.label));
  for (const r of rows) {
    const studentId = cell(r.studentId);
    const name = cell(r.name);
    const email = cell(r.email).toLowerCase();
    const category = cell(r.category);
    if (!studentId) reject(r, "MISSING_STUDENT_ID");
    else if (studentId.length > MAX_STUDENT_ID || !undergrad.test(studentId)) reject(r, "INVALID_STUDENT_ID");
    else if (!name) reject(r, "MISSING_NAME");
    else if (email && (email.length > MAX_EMAIL || !EMAIL.test(email))) reject(r, "INVALID_EMAIL");
    else if (seen.has(studentId)) reject(r, "DUPLICATE_STUDENT_ID");
    else {
      seen.add(studentId);
      members.push({ studentId, name: name.slice(0, MAX_TEXT), email: email || null, category: category.slice(0, MAX_TEXT) || null });
    }
  }
  return { members, rejected };
}

/** 명단의 해시: 학번순으로 정렬한 [학번, 이름, 메일, 분류] 배열의 JSON 을 SHA-256. */
export function contentHash(members: Member[]): string {
  const sorted = [...members].sort((a, b) => (a.studentId < b.studentId ? -1 : a.studentId > b.studentId ? 1 : 0));
  return sha256Hex(JSON.stringify(sorted.map((m) => [m.studentId, m.name, m.email ?? "", m.category ?? ""])));
}

/** emailCleared: 다른 것은 그대로인데 메일만 비게 된 사람 수 (메일 열 없이 다시 올린 경우). changed 에는 넣지 않는다. */
export type Changes = { added: number; removed: number; changed: number; emailCleared: number };

/** 앞 버전과 비교한 변경 요약 */
export function diffMembers(prev: Member[], next: Member[]): Changes {
  const before = new Map(prev.map((m) => [m.studentId, m]));
  let added = 0;
  let changed = 0;
  let emailCleared = 0;
  for (const m of next) {
    const b = before.get(m.studentId);
    if (!b) added++;
    else if (b.name !== m.name || (b.category ?? "") !== (m.category ?? "")) changed++;
    else if (b.email && !m.email) emailCleared++;
    else if ((b.email ?? "") !== (m.email ?? "")) changed++;
  }
  const after = new Set(next.map((m) => m.studentId));
  const removed = prev.filter((m) => !after.has(m.studentId)).length;
  return { added, removed, changed, emailCleared };
}

export const summaryText = (c: Changes): string =>
  `+${c.added}, −${c.removed}${c.changed ? `, ~${c.changed}` : ""}${c.emailCleared ? `, 메일 −${c.emailCleared}` : ""}`;

export type CategoryCount = { category: string | null; count: number };

/** 분류별 인원. 분류가 없는 사람은 맨 뒤에 category: null 로 센다. */
export function categoryCounts(members: Member[]): CategoryCount[] {
  const counts = new Map<string, number>();
  for (const m of members) counts.set(m.category ?? "", (counts.get(m.category ?? "") ?? 0) + 1);
  return [...counts.entries()]
    .sort(([a], [b]) => (a === "" ? 1 : b === "" ? -1 : a < b ? -1 : a > b ? 1 : 0))
    .map(([category, count]) => ({ category: category || null, count }));
}
