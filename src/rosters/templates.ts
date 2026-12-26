// 명단 양식. 표(행의 배열)에서 머리글 행을 찾아 "학번·이름·분류" 행으로 바꾼다.
// 양식을 더하려면 Template 하나를 만들어 TEMPLATES 에 넣는다(앞에 둔 것부터 머리글을 맞춰 본다).
import { ApiError, badRequest } from "../common/errors.js";
import { cell, type RawRow, type Rejected, rejection, tableFromCsv, tableFromFile } from "./roster-parser.js";

export const TEMPLATE_IDS = ["standard", "housing"] as const;
export type TemplateId = (typeof TEMPLATE_IDS)[number];
export const isTemplateId = (s: unknown): s is TemplateId => (TEMPLATE_IDS as readonly unknown[]).includes(s);

export type Table = unknown[][];
export type Parsed = {
  rows: RawRow[];
  /** 행으로 만들지 못한 칸 (검증 단계의 거부와 합쳐 돌려준다) */
  rejected: Rejected[];
  /** 읽은 호실 수. 호실 단위가 아닌 양식은 null */
  rooms: number | null;
};

type Template = {
  id: TemplateId;
  /** 머리글 행의 위치(0부터). 이 양식이 아니면 -1 */
  headerAt(table: Table): number;
  parse(table: Table, headerAt: number): Parsed;
  /** 이 양식을 골랐는데 머리글을 찾지 못했을 때의 안내 */
  headerHelp: string;
};

const HEADER_SEARCH_ROWS = 10;
const norm = (v: unknown): string => cell(v).toLowerCase().replace(/\s+/g, "");
const findHeader = (table: Table, ok: (labels: string[]) => boolean): number => {
  for (let i = 0; i < Math.min(table.length, HEADER_SEARCH_ROWS); i++) if (ok((table[i] ?? []).map(norm))) return i;
  return -1;
};
const blank = (r: unknown[]) => r.every((v) => cell(v) === "");

// ── 기본: 학번, 이름, (메일), (분류) ──

const STANDARD: Record<"studentId" | "name" | "email" | "category", string[]> = {
  studentId: ["학번", "studentid", "student_id", "id"],
  name: ["이름", "성명", "name"],
  email: ["메일", "이메일", "email", "e-mail", "mail"],
  category: ["분류", "하우스", "category", "house"],
};

const standard: Template = {
  id: "standard",
  headerHelp: "머리글 행에서 '학번' 열을 찾을 수 없습니다.",
  headerAt: (table) => findHeader(table, (labels) => labels.some((h) => STANDARD.studentId.includes(h))),
  parse(table, headerAt) {
    const header = (table[headerAt] ?? []).map(norm);
    const col = (names: string[]) => header.findIndex((h) => names.includes(h));
    const cols = { studentId: col(STANDARD.studentId), name: col(STANDARD.name), email: col(STANDARD.email), category: col(STANDARD.category) };
    const rows: RawRow[] = [];
    for (let i = headerAt + 1; i < table.length; i++) {
      const r = table[i] ?? [];
      if (blank(r)) continue;
      rows.push({
        row: i + 1,
        studentId: r[cols.studentId],
        name: cols.name >= 0 ? r[cols.name] : "",
        email: cols.email >= 0 ? r[cols.email] : "",
        category: cols.category >= 0 ? r[cols.category] : "",
      });
    }
    return { rows, rejected: [], rooms: null };
  },
};

// ── 하우스 거주자 (호실배정표): 동 | 호실 | 인실 | G/I/S/T | 거주현황 … | 제한 ──
// 한 행이 호실 하나이고, 거주현황 아래의 칸마다 "이름(학번)" 한 명이 들어 있다. 빈 칸은 빈 자리다.
// 동과 호실은 거부 사유를 알려 줄 때만 쓰고 저장하지 않는다. 분류에는 하우스만 넣는다.

const HOUSING = { building: ["동"], room: ["호실", "호"], house: ["g/i/s/t", "하우스", "house"], residents: ["거주현황", "거주자"] };
/**
 * 이름(학번). 전각 괄호와 띄어쓰기, 뒤에 붙은 메모는 받아 준다.
 * 칸의 길이를 먼저 확인하고(MAX_RESIDENT_CELL), 반복 횟수에도 끝을 둔다: 긴 칸 하나로 시간이 길이의 제곱만큼 걸리지 않도록.
 */
const RESIDENT = /^(\S.{0,99}?)\s{0,5}\(\s{0,5}(\d{8})\s{0,5}\)/;
const MAX_RESIDENT_CELL = 300;

const housing: Template = {
  id: "housing",
  headerHelp: "하우스 거주자 양식의 머리글(호실, 거주현황)을 찾을 수 없습니다. 머리글 행까지 함께 넣어 주세요.",
  headerAt: (table) => findHeader(table, (labels) => labels.some((h) => HOUSING.room.includes(h)) && labels.some((h) => HOUSING.residents.includes(h))),
  parse(table, headerAt) {
    const header = (table[headerAt] ?? []).map(norm);
    const col = (names: string[]) => header.findIndex((h) => names.includes(h));
    const cols = { building: col(HOUSING.building), room: col(HOUSING.room), house: col(HOUSING.house), residents: col(HOUSING.residents) };
    // 거주현황은 병합된 머리글이다: 그 칸부터 다음 머리글이 나오기 전까지가 모두 거주자 칸이다.
    const next = header.findIndex((h, i) => i > cols.residents && h !== "");
    const rows: RawRow[] = [];
    const rejected: Rejected[] = [];
    let rooms = 0;
    for (let i = headerAt + 1; i < table.length; i++) {
      const r = table[i] ?? [];
      if (blank(r)) continue;
      rooms++;
      const building = cols.building >= 0 ? cell(r[cols.building]) : "";
      const label = [building, cell(r[cols.room])].filter(Boolean).join(" ") || `${i + 1}행`;
      // C동은 하우스 칸이 비어 있다. C동 거주자는 C 하우스다.
      const house = (cols.house >= 0 ? cell(r[cols.house]).toUpperCase() : "") || (/^c/i.test(building) ? "C" : "");
      const end = next < 0 ? r.length : next;
      for (let c = cols.residents; c < end; c++) {
        const text = cell(r[c]).replace(/（/g, "(").replace(/）/g, ")");
        if (!text) continue;
        const m = text.length > MAX_RESIDENT_CELL ? null : RESIDENT.exec(text);
        if (!m) rejected.push(rejection(i + 1, "INVALID_RESIDENT", label));
        else if (!house) rejected.push(rejection(i + 1, "MISSING_HOUSE", label));
        else rows.push({ row: i + 1, label, studentId: m[2], name: m[1], email: "", category: house });
      }
    }
    return { rows, rejected, rooms };
  },
};

export const TEMPLATES: readonly Template[] = [housing, standard];

/** 머리글을 보고 양식을 알아낸다. 어느 것도 아니면 null */
export function detectTemplate(table: Table): TemplateId | null {
  return TEMPLATES.find((t) => t.headerAt(table) >= 0)?.id ?? null;
}

/**
 * 표를 행으로 바꾼다. wanted 가 없으면 머리글을 보고 양식을 고른다.
 * 고른 양식의 머리글이 없으면 400 ROSTER_HEADER_NOT_FOUND (본문의 detected 에 맞아 보이는 양식을 함께 알려 준다).
 */
export function readTable(table: Table, wanted?: TemplateId): Parsed & { template: TemplateId; detected: TemplateId | null } {
  const detected = detectTemplate(table);
  const template = TEMPLATES.find((t) => t.id === (wanted ?? detected ?? "standard"))!;
  const headerAt = template.headerAt(table);
  if (headerAt < 0) throw new ApiError(400, "ROSTER_HEADER_NOT_FOUND", template.headerHelp, { detected });
  return { ...template.parse(table, headerAt), template: template.id, detected };
}

export const tableFromText = (text: string): Table => tableFromCsv(text);

export function readFile(buf: Uint8Array, fileName: string, wanted?: TemplateId) {
  return readTable(tableFromFile(buf, fileName), wanted);
}

export function readText(text: string, wanted?: TemplateId) {
  if (!text.trim()) throw badRequest("붙여 넣은 내용이 비어 있습니다.", "ROSTER_EMPTY");
  return readTable(tableFromText(text), wanted);
}
