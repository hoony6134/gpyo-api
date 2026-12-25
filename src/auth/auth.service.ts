import { Injectable } from "@nestjs/common";
import type { User } from "@prisma/client";
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
import { AuditService } from "../audit/audit.service.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { ApiError, forbidden, notFound } from "../common/errors.js";
import { PrismaService } from "../common/prisma.service.js";
import type { RequestUser } from "./decorators.js";

const SESSION_ISSUER = "gpyo-api";

export type Identity = { sub: string; name: string; email: string; studentId: string | null; studentIdVerified: boolean };
export type PublicUser = { id: string; name: string; email: string; studentId: string | null };

export const publicUser = (u: Pick<User, "id" | "name" | "email" | "studentId">): PublicUser => ({
  id: u.id,
  name: u.name,
  email: u.email,
  studentId: u.studentId,
});

@Injectable()
export class AuthService {
  private jwks: JWTVerifyGetKey | null = null;

  constructor(
    private readonly config: AppConfig,
    private readonly prisma: PrismaService,
    private readonly clock: Clock,
    private readonly audit: AuditService,
  ) {}

  /** 인포팀 계정의 OIDC ID 토큰을 JWKS 로 검증하고 필요한 값만 꺼낸다. */
  async verifyIdToken(idToken: string): Promise<Identity> {
    const oidc = this.config.oidc;
    if (!oidc) throw new ApiError(503, "OIDC_NOT_CONFIGURED", "로그인 설정이 되어 있지 않습니다.");
    this.jwks ??= createRemoteJWKSet(new URL(oidc.jwksUrl));
    let claims: Record<string, unknown>;
    try {
      const { payload } = await jwtVerify(idToken, this.jwks, {
        issuer: oidc.issuer,
        audience: oidc.audience,
        algorithms: ["RS256", "ES256", "PS256", "EdDSA"],
        currentDate: this.clock.now(),
      });
      claims = payload;
    } catch {
      throw new ApiError(401, "INVALID_ID_TOKEN", "로그인 정보를 확인할 수 없습니다. 다시 로그인해 주세요.");
    }
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
    const sub = str(claims.sub);
    if (!sub) throw new ApiError(401, "INVALID_ID_TOKEN", "로그인 정보를 확인할 수 없습니다. 다시 로그인해 주세요.");
    return {
      sub,
      name: str(claims[oidc.nameClaim]),
      email: str(claims[oidc.emailClaim]).toLowerCase(),
      studentId: str(claims[oidc.studentIdClaim]) || null,
      studentIdVerified: claims[oidc.studentIdVerifiedClaim] === true,
    };
  }

  /**
   * 로그인 처리. 인증된 학부생 학번(UNDERGRAD_REGEX)이 있는 계정만 받는다.
   * 투표 자격은 여기서 정하지 않는다: 선거인 명부로만 정해진다.
   */
  async login(idn: Identity): Promise<{ token: string; user: PublicUser }> {
    if (!idn.studentId || !idn.studentIdVerified || !this.config.undergradRegex.test(idn.studentId)) {
      await this.audit.append({
        action: "auth.login.denied",
        resourceType: "SYSTEM",
        detail: { reason: !idn.studentId ? "NO_STUDENT_ID" : !idn.studentIdVerified ? "STUDENT_ID_NOT_VERIFIED" : "NOT_UNDERGRAD" },
      });
      throw forbidden("학번이 인증된 학부생 계정만 이용할 수 있습니다.", "NOT_UNDERGRAD");
    }
    const now = this.clock.now();
    const data = { name: idn.name, email: idn.email, studentId: idn.studentId, studentIdVerified: true, lastLoginAt: now };
    const user = await this.prisma.user.upsert({ where: { sub: idn.sub }, create: { sub: idn.sub, ...data }, update: data });

    if (this.config.systemAdminSubs.has(idn.sub)) await this.bootstrapSystemAdmin(user.id);

    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user.id)
      .setIssuer(SESSION_ISSUER)
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(now.getTime() / 1000) + this.config.sessionTtlMin * 60)
      .sign(this.config.sessionSecret);
    return { token, user: publicUser(user) };
  }

  /** SYSTEM_ADMIN_SUBS 에 적힌 계정이 처음 로그인하면 시스템 관리자 권한을 준다. */
  private async bootstrapSystemAdmin(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/bootstrap/" + userId}))`;
      const has = await tx.grant.findFirst({ where: { userId, role: "SYSTEM_ADMIN", resourceType: "SYSTEM" } });
      if (has) return; // 회수된 적이 있어도 다시 주지 않는다
      const g = await tx.grant.create({
        data: { userId, role: "SYSTEM_ADMIN", resourceType: "SYSTEM", grantedById: userId, note: "SYSTEM_ADMIN_SUBS" },
      });
      await this.audit.append(
        { actorId: null, action: "grant.bootstrap", resourceType: "SYSTEM", detail: { grantId: g.id, userId, role: "SYSTEM_ADMIN" } },
        tx,
      );
    });
  }

  async devLogin(body: { studentId: string; name: string; email: string }) {
    if (this.config.authMode !== "dev") throw notFound();
    return this.login({
      sub: `dev:${body.studentId}`,
      name: body.name,
      email: body.email.toLowerCase(),
      studentId: body.studentId,
      studentIdVerified: true,
    });
  }

  /** 세션 JWT → 사용자. 틀렸거나 만료됐으면 null. */
  async userFromSession(token: string): Promise<RequestUser | null> {
    let userId: string;
    try {
      const { payload } = await jwtVerify(token, this.config.sessionSecret, {
        issuer: SESSION_ISSUER,
        algorithms: ["HS256"],
        currentDate: this.clock.now(),
      });
      if (!payload.sub) return null;
      userId = payload.sub;
    } catch {
      return null;
    }
    const u = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!u) return null;
    return { id: u.id, sub: u.sub, name: u.name, email: u.email, studentId: u.studentIdVerified ? u.studentId : null };
  }
}
