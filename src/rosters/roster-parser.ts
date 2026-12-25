// 명단 파일(csv / xls / xlsx)과 JSON 행을 읽고 검증한다. DB 를 쓰지 않는 순수 함수만 둔다.
import iconv from "iconv-lite";
import Papa from "papaparse";
import * as XLSX from "xlsx";
import { sha256Hex } from "../common/canonical.js";
import { badRequest } from "../common/errors.js";

export type RawRow = { row: number; studentId: unknown; name: unknown; email?: unknown; category?: unknown };
export type Member = { studentId: string; name: string; email: string | null; category: string | null };
export type RejectReason = "MISSING_STUDENT_ID" | "INVALID_STUDENT_ID" | "MISSING_NAME" | "INVALID_EMAIL" | "DUPLICATE_STUDENT_ID";
export type Rejected = { row: number; reason: RejectReason; message: string };

const MESSAGES: Record<RejectReason, string> = {
  MISSING_STUDENT_ID: "학번이 비어 있습니다.",
  INVALID_STUDENT_ID: "학부생 학번 형식이 아닙니다.",
  MISSING_NAME: "이름이 비어 있습니다.",
  INVALID_EMAIL: "메일 주소 형식이 아닙니다.",
  DUPLICATE_STUDENT_ID: "같은 학번이 앞에 이미 있습니다.",
};

const HEADERS: Record<"studentId" | "name" | "email" | "category", string[]> = {
  studentId: ["학번", "studentid", "student_id", "student id", "id"],
  name: ["이름", "성명", "name"],
  email: ["메일", "이메일", "email", "e-mail", "mail"],
  category: ["분류", "하우스", "category", "house"],
};
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MAX_ROWS = 20_000;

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

const cell = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());

function tableFromFile(buf: Uint8Array, fileName: string): unknown[][] {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b;
  const isOle = buf[0] === 0xd0 && buf[1] === 0xcf && buf[2] === 0x11 && buf[3] === 0xe0;
  if (ext === "csv" && !isZip && !isOle) {
    const parsed = Papa.parse<string[]>(decodeText(buf), { skipEmptyLines: "greedy" });
    return parsed.data;
  }
  if ((ext === "xlsx" && isZip) || (ext === "xls" && isOle)) {
    let wb: XLSX.WorkBook;
    try {
      wb = XLSX.read(buf, { type: "buffer", cellFormula: false, cellHTML: false, cellStyles: false });
    } catch {
      throw badRequest("엑셀 파일을 읽을 수 없습니다.", "ROSTER_FILE_UNREADABLE");
    }
    const ws = wb.Sheets[wb.SheetNames[0]];
    if (!ws) throw badRequest("엑셀 파일에 시트가 없습니다.", "ROSTER_FILE_UNREADABLE");
    return XLSX.utils.sheet_to_json<unknown[]>(ws, { header: 1, raw: true, defval: "", blankrows: true });
  }
  throw badRequest("csv, xls, xlsx 파일만 올릴 수 있습니다.", "ROSTER_FILE_TYPE");
}

/** 파일을 행으로 바꾼다. 첫 10행 안에서 "학번" 열이 있는 머리글 행을 찾는다. row 는 파일에서 보이는 행 번호(1부터). */
export function rowsFromFile(buf: Uint8Array, fileName: string): RawRow[] {
  const table = tableFromFile(buf, fileName);
  const find = (header: string[], names: string[]) => header.findIndex((h) => names.includes(h));
  let headerAt = -1;
  let cols = { studentId: -1, name: -1, email: -1, category: -1 };
  for (let i = 0; i < Math.min(table.length, 10); i++) {
    const header = (table[i] ?? []).map((h) => cell(h).toLowerCase());
    const sid = find(header, HEADERS.studentId);
    if (sid < 0) continue;
    headerAt = i;
    cols = { studentId: sid, name: find(header, HEADERS.name), email: find(header, HEADERS.email), category: find(header, HEADERS.category) };
    break;
  }
  if (headerAt < 0) throw badRequest("머리글 행에서 '학번' 열을 찾을 수 없습니다.", "ROSTER_HEADER_NOT_FOUND");
  const out: RawRow[] = [];
  for (let i = headerAt + 1; i < table.length; i++) {
    const r = table[i] ?? [];
    if (r.every((v) => cell(v) === "")) continue;
    out.push({
      row: i + 1,
      studentId: r[cols.studentId],
      name: cols.name >= 0 ? r[cols.name] : "",
      email: cols.email >= 0 ? r[cols.email] : "",
      category: cols.category >= 0 ? r[cols.category] : "",
    });
  }
  return out;
}

/** 행을 검증한다. 틀린 행은 사유와 함께 따로 돌려주고, 같은 학번은 처음 것만 받는다. */
export function validateRows(rows: RawRow[], undergrad: RegExp): { members: Member[]; rejected: Rejected[] } {
  if (rows.length > MAX_ROWS) throw badRequest(`한 번에 ${MAX_ROWS}행까지만 올릴 수 있습니다.`, "ROSTER_TOO_LARGE");
  const members: Member[] = [];
  const rejected: Rejected[] = [];
  const seen = new Set<string>();
  const reject = (row: number, reason: RejectReason) => rejected.push({ row, reason, message: MESSAGES[reason] });
  for (const r of rows) {
    const studentId = cell(r.studentId);
    const name = cell(r.name);
    const email = cell(r.email).toLowerCase();
    const category = cell(r.category);
    if (!studentId) reject(r.row, "MISSING_STUDENT_ID");
    else if (!undergrad.test(studentId)) reject(r.row, "INVALID_STUDENT_ID");
    else if (!name) reject(r.row, "MISSING_NAME");
    else if (email && !EMAIL.test(email)) reject(r.row, "INVALID_EMAIL");
    else if (seen.has(studentId)) reject(r.row, "DUPLICATE_STUDENT_ID");
    else {
      seen.add(studentId);
      members.push({ studentId, name: name.slice(0, 100), email: email || null, category: category || null });
    }
  }
  return { members, rejected };
}

/** 명단의 해시: 학번순으로 정렬한 [학번, 이름, 메일, 분류] 배열의 JSON 을 SHA-256. */
export function contentHash(members: Member[]): string {
  const sorted = [...members].sort((a, b) => (a.studentId < b.studentId ? -1 : a.studentId > b.studentId ? 1 : 0));
  return sha256Hex(JSON.stringify(sorted.map((m) => [m.studentId, m.name, m.email ?? "", m.category ?? ""])));
}

export type Changes = { added: number; removed: number; changed: number };

/** 앞 버전과 비교한 변경 요약 */
export function diffMembers(prev: Member[], next: Member[]): Changes {
  const before = new Map(prev.map((m) => [m.studentId, m]));
  let added = 0;
  let changed = 0;
  for (const m of next) {
    const b = before.get(m.studentId);
    if (!b) added++;
    else if (b.name !== m.name || (b.email ?? "") !== (m.email ?? "") || (b.category ?? "") !== (m.category ?? "")) changed++;
  }
  const after = new Set(next.map((m) => m.studentId));
  const removed = prev.filter((m) => !after.has(m.studentId)).length;
  return { added, removed, changed };
}

export const summaryText = (c: Changes): string => `+${c.added}, −${c.removed}${c.changed ? `, ~${c.changed}` : ""}`;
