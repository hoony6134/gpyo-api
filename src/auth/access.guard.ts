import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { unauthorized } from "../common/errors.js";
import { RbacService } from "../rbac/rbac.service.js";
import { AuthService } from "./auth.service.js";
import { PERM_KEY, PUBLIC_KEY, type PermRequirement, type RequestUser } from "./decorators.js";

/** 모든 경로에 걸리는 문지기: 세션 JWT 확인 → (@RequirePerm 이 있으면) 권한 확인. */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly rbac: RbacService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: RequestUser }>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets) === true;

    const header = req.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : null;
    const user = token ? await this.auth.userFromSession(token) : null;
    if (user) req.user = user;
    if (isPublic) return true;
    if (!user) throw unauthorized(token ? "세션이 만료되었거나 올바르지 않습니다. 다시 로그인해 주세요." : undefined);

    const need = this.reflector.getAllAndOverride<PermRequirement | undefined>(PERM_KEY, targets);
    if (need) {
      const id = need.param ? String(req.params[need.param] ?? "") : null;
      await this.rbac.require(user.id, need.perm, { type: need.resourceType, id });
    }
    return true;
  }
}
