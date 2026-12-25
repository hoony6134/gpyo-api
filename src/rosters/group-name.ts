import { badRequest } from "../common/errors.js";

export const GROUP_NAME_MAX = 100;

/** 명단 이름: 앞뒤 공백을 떼고 이어진 공백을 하나로. 1~100자가 아니면 400. */
export function groupName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  const length = [...name].length;
  if (length < 1 || length > GROUP_NAME_MAX) throw badRequest(`명단 이름은 1자 이상 ${GROUP_NAME_MAX}자 이하로 적어 주세요.`, "GROUP_NAME_INVALID");
  return name;
}
