import { badRequest } from "../common/errors.js";

/** 후보(선택지)에 붙이는 참고 자료. 파일을 받지 않고 제목이 붙은 링크만 둔다. */
export const MATERIAL_KINDS = ["POLICY", "POSTER", "OTHER"] as const;
export type MaterialKind = (typeof MATERIAL_KINDS)[number];
export type Material = { kind: MaterialKind; title: string; url: string };

export const MAX_MATERIALS = 10;
export const MAX_MATERIAL_TITLE = 80;
export const MAX_MATERIAL_URL = 2000;

const isKind = (v: unknown): v is MaterialKind => (MATERIAL_KINDS as readonly unknown[]).includes(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 자료 하나를 확인해 저장할 모양으로 돌려준다. 잘못됐으면 무엇이 잘못됐는지 적은 글을 돌려준다. */
export function parseMaterial(raw: unknown): Material | string {
  if (!isObject(raw)) return "자료의 형식이 올바르지 않습니다.";
  if (!isKind(raw.kind)) return "자료의 종류는 POLICY(정책자료집), POSTER(포스터), OTHER(기타 자료) 중 하나여야 합니다.";
  if (typeof raw.title !== "string") return "자료의 제목을 적어 주세요.";
  const title = raw.title.trim();
  if (title.length < 1) return "자료의 제목을 적어 주세요.";
  if (title.length > MAX_MATERIAL_TITLE) return `자료의 제목은 ${MAX_MATERIAL_TITLE}자까지 적을 수 있습니다.`;
  if (typeof raw.url !== "string" || !raw.url.trim()) return "자료의 주소를 적어 주세요.";
  const input = raw.url.trim();
  if (input.length > MAX_MATERIAL_URL) return `자료의 주소는 ${MAX_MATERIAL_URL}자까지 적을 수 있습니다.`;
  // URL 해석기는 주소 안의 탭·줄바꿈을 조용히 지운다. 그런 주소는 받지 않는다.
  if (/\s/.test(input)) return "자료의 주소에 공백이나 줄바꿈이 들어 있습니다.";
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return "자료의 주소가 올바르지 않습니다.";
  }
  if (url.protocol !== "https:") return "자료의 주소는 https:// 로 시작해야 합니다.";
  if (!/^https:\/\//i.test(input) || !url.hostname) return "자료의 주소가 올바르지 않습니다.";
  if (url.username || url.password) return "자료의 주소에 계정 정보를 넣을 수 없습니다.";
  if (url.href.length > MAX_MATERIAL_URL) return `자료의 주소는 ${MAX_MATERIAL_URL}자까지 적을 수 있습니다.`;
  return { kind: raw.kind, title, url: url.href };
}

/**
 * 선택지의 `detail` 을 저장하기 전에 확인한다. `materials` 만 해석하고 나머지 키는 그대로 둔다.
 * 잘못된 자료가 하나라도 있으면 400 `INVALID_MATERIAL`.
 */
export function checkOptionDetail(detail: Record<string, unknown> | undefined, label: string): Record<string, unknown> | undefined {
  if (detail === undefined || !("materials" in detail)) return detail;
  const fail = (message: string) => badRequest(`「${label}」 ${message}`, "INVALID_MATERIAL");
  const { materials, ...rest } = detail;
  if (materials === undefined || materials === null) return rest;
  if (!Array.isArray(materials)) throw fail("자료는 목록으로 보내야 합니다.");
  if (materials.length > MAX_MATERIALS) throw fail(`자료는 선택지마다 ${MAX_MATERIALS}개까지 붙일 수 있습니다.`);
  const parsed = materials.map((raw, i) => {
    const m = parseMaterial(raw);
    if (typeof m === "string") throw fail(`${i + 1}번째 자료: ${m}`);
    return m;
  });
  return { ...rest, materials: parsed };
}

/** 저장된 `detail` 에서 자료만 꺼낸다. 규칙에 맞지 않는 항목은 내보내지 않는다. */
export function materialsOf(detail: unknown): Material[] {
  if (!isObject(detail) || !Array.isArray(detail.materials)) return [];
  return detail.materials
    .slice(0, MAX_MATERIALS)
    .map(parseMaterial)
    .filter((m): m is Material => typeof m !== "string");
}
