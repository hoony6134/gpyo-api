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

export const cell = (v: unknown): string => (v === null || v === undefined ? "" : String(v).trim());

export function tableFromFile(buf: Uint8Array, fileName: string): unknown[][] {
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
    else if (!undergrad.test(studentId)) reject(r, "INVALID_STUDENT_ID");
    else if (!name) reject(r, "MISSING_NAME");
    else if (email && !EMAIL.test(email)) reject(r, "INVALID_EMAIL");
    else if (seen.has(studentId)) reject(r, "DUPLICATE_STUDENT_ID");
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
