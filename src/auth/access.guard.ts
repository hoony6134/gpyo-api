import { type CanActivate, type ExecutionContext, Injectable } from "@nestjs/common";
import { PATH_METADATA } from "@nestjs/common/constants.js";
import { Reflector } from "@nestjs/core";
import type { Request } from "express";
import { unauthorized } from "../common/errors.js";
import { VisibilityService } from "../elections/visibility.js";
import { RbacService } from "../rbac/rbac.service.js";
import { AuthService } from "./auth.service.js";
import { PERM_KEY, PUBLIC_KEY, type PermRequirement, type RequestUser } from "./decorators.js";

/** 선거 하나를 가리키는 경로. 경로 변수 이름은 늘 id 다. */
const ELECTION_ROUTE = /^\/?elections\/:id(\/|$)/;

/**
 * 모든 경로에 걸리는 문지기: 세션 JWT 확인 → (선거 하나를 가리키는 경로면) 공개 범위 확인 → (@RequirePerm 이 있으면) 권한 확인.
 * 공개 범위를 권한보다 먼저 본다: 볼 수 없는 선거는 401·403 이 아니라 없는 선거와 같은 404 로 답해야 한다.
 */
@Injectable()
export class AccessGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly auth: AuthService,
    private readonly rbac: RbacService,
    private readonly visibility: VisibilityService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const req = ctx.switchToHttp().getRequest<Request & { user?: RequestUser }>();
    const targets = [ctx.getHandler(), ctx.getClass()];
    const isPublic = this.reflector.getAllAndOverride<boolean>(PUBLIC_KEY, targets) === true;

    const header = req.headers.authorization;
    const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice(7).trim() : null;
    const user = token ? await this.auth.userFromSession(token) : null;
    if (user) req.user = user;
    const path = this.reflector.get<string | string[] | undefined>(PATH_METADATA, ctx.getHandler());
    const onElection = (Array.isArray(path) ? path : [path ?? ""]).some((x) => ELECTION_ROUTE.test(x));
    // 로그인이 필요한 경로는 로그인부터 묻는다. 로그인 없이 부르는 경로와 로그인한 사람에게는 공개 범위를 적용한다.
    if (onElection && (isPublic || user)) await this.visibility.gate(user ?? undefined, String(req.params.id ?? ""));
    if (isPublic) return true;
    if (!user) throw unauthorized(token ? "세션이 만료되었거나 올바르지 않습니다. 다시 로그인해 주세요." : undefined);

    const need = this.reflector.getAllAndOverride<PermRequirement | undefined>(PERM_KEY, targets);
    if (need) {
      let id = need.param ? String(req.params[need.param] ?? "") : null;
      // 단체를 가리키는 경로 변수에는 id 나 주소 이름(slug)이 온다. 권한은 id 로만 따지므로 여기서 id 로 바꾼다(id 가 먼저다).
      if (need.resourceType === "ORGANIZATION" && id !== null) id = (await this.rbac.findOrg(id)).id;
      await this.rbac.require(user.id, need.perm, { type: need.resourceType, id });
    }
    return true;
  }
}
