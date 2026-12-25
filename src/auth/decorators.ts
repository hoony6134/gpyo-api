import { createParamDecorator, type ExecutionContext, SetMetadata } from "@nestjs/common";
import type { ResourceType } from "@prisma/client";
import type { Permission } from "../rbac/permissions.js";

export type RequestUser = { id: string; sub: string; name: string; email: string; studentId: string | null };

export const PUBLIC_KEY = "gpyo:public";
/** 로그인 없이 부를 수 있는 경로. 유효한 세션이 함께 오면 사용자를 붙여 준다. */
export const Public = () => SetMetadata(PUBLIC_KEY, true);

export const PERM_KEY = "gpyo:perm";
export type PermRequirement = { perm: Permission; resourceType: ResourceType; param?: string };
/** 이 경로에 필요한 권한. param 은 자원 id 가 들어 있는 경로 변수 이름. */
export const RequirePerm = (perm: Permission, resourceType: ResourceType, param?: string) =>
  SetMetadata(PERM_KEY, { perm, resourceType, param } satisfies PermRequirement);

export const CurrentUser = createParamDecorator((_: unknown, ctx: ExecutionContext): RequestUser | undefined => {
  return ctx.switchToHttp().getRequest<{ user?: RequestUser }>().user;
});
