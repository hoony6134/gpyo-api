import { Injectable } from "@nestjs/common";
import type { User } from "@prisma/client";
import { createRemoteJWKSet, jwtVerify, SignJWT, type JWTVerifyGetKey } from "jose";
import { AuditService } from "../audit/audit.service.js";
import { Clock } from "../common/clock.js";
import { AppConfig } from "../common/config.js";
import { ApiError, forbidden, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService } from "../common/prisma.service.js";
import type { RequestUser } from "./decorators.js";

const SESSION_ISSUER = "gpyo-api";

const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 3_600_000;
/** 그 날(한국 시각)의 0시. 사용자 표의 가입·로그인 시각은 날짜까지만 남긴다. */
export const dayOf = (t: Date): Date => new Date(Math.floor((t.getTime() + KST_OFFSET_MS) / DAY_MS) * DAY_MS - KST_OFFSET_MS);

export type Identity = {
  sub: string; name: string; email: string; studentId: string | null; studentIdVerified: boolean;
  /** 이메일 클레임이 학생 메일 형식(OIDC_EMAIL_DOMAINS)에 맞는지. 확인하지 않는 로그인(dev)에서는 없다 */
  emailAllowed?: boolean;
};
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
        // 만료 시각·발급 시각이 없는 토큰은 받지 않는다(jose 는 exp 가 있을 때만 만료를 본다).
        requiredClaims: ["exp", "iat", "sub"],
        // 방금 로그인해서 받은 토큰만 받는다: 새어 나간 토큰을 나중에 다시 쓰는 것을 줄인다.
        maxTokenAge: oidc.maxTokenAgeSec,
      });
      // 대상이 여럿인 토큰은 우리 클라이언트에게 발급된 것(azp)이어야 하고, azp 가 있으면 우리 클라이언트여야 한다 (OIDC Core 3.1.3.7).
      const audiences = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
      if ((audiences.length > 1 || payload.azp !== undefined) && payload.azp !== oidc.audience) throw new Error("azp");
      claims = payload;
    } catch {
      throw new ApiError(401, "INVALID_ID_TOKEN", "로그인 정보를 확인할 수 없습니다. 다시 로그인해 주세요.");
    }
    const str = (v: unknown) => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");
    const sub = str(claims.sub);
    if (!sub) throw new ApiError(401, "INVALID_ID_TOKEN", "로그인 정보를 확인할 수 없습니다. 다시 로그인해 주세요.");
    // 이메일은 다듬지 않고 받은 그대로(소문자로만 바꿔) 형식과 도메인을 본다. 앞뒤 공백이나 따옴표가 있으면 맞지 않는다.
    const rawEmail = claims[oidc.emailClaim];
    const emailAllowed = !oidc.emailPattern
      || (typeof rawEmail === "string" && rawEmail.length <= 254 && !rawEmail.includes("..") && oidc.emailPattern.test(rawEmail.toLowerCase()));
    return {
      sub,
      name: str(claims[oidc.nameClaim]),
      email: str(claims[oidc.emailClaim]).toLowerCase(),
      studentId: str(claims[oidc.studentIdClaim]) || null,
      studentIdVerified: claims[oidc.studentIdVerifiedClaim] === true,
      emailAllowed,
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
    // 학생 메일 도메인이 아닌 계정(교직원 도메인 등)은 학번을 스스로 적어 낼 수 있으므로 받지 않는다
    if (idn.emailAllowed === false) {
      await this.audit.append({ action: "auth.login.denied", resourceType: "SYSTEM", detail: { reason: "EMAIL_NOT_ALLOWED" } });
      throw forbidden("학교에서 받은 학생 메일 주소로 가입한 계정만 이용할 수 있습니다.", "EMAIL_NOT_ALLOWED");
    }
    const now = this.clock.now();
    const user = await this.saveBound(idn, idn.studentId, now);

    if (this.config.systemAdminSubs.has(idn.sub)) await this.bootstrapSystemAdmin(user.id);
    // 성공한 로그인은 감사 로그에 적지 않는다(거부만 적는다). 투표권 발급 기록(token.issue)에는 일부러 사람을 적지 않는데,
    // 같은 체인에 "누가 몇 시 몇 분 몇 초에 로그인했다"가 나란히 있으면 순서와 시각으로 둘을 이어 붙일 수 있다.

    const token = await new SignJWT({})
      .setProtectedHeader({ alg: "HS256" })
      .setSubject(user.id)
      .setIssuer(SESSION_ISSUER)
      .setIssuedAt(Math.floor(now.getTime() / 1000))
      .setExpirationTime(Math.floor(now.getTime() / 1000) + this.config.sessionTtlMin * 60)
      .sign(this.config.sessionSecret);
    return { token, user: publicUser(user) };
  }

  /**
   * 계정(sub)과 학번을 묶어 저장한다.
   *
   * - 처음 로그인할 때의 학번이 그 계정에 묶인다. 다음부터 다른 학번으로 오면 받지 않는다(STUDENT_ID_CHANGED).
   * - 한 학번은 한 계정에만 묶인다. 이미 다른 계정에 묶인 학번으로 오면 받지 않는다(STUDENT_ID_TAKEN).
   * - 거부는 감사 로그에 남긴다. 학번이 정정됐거나 계정을 새로 만든 사람은 시스템 관리자가 묶음을 풀어 준다(resetStudentId).
   *
   * 투표권은 (선거, 학번)마다 한 번 발급되므로, 계정의 학번이 바뀔 수 있으면 한 계정이 여러 사람 몫을 받을 수 있다.
   */
  private async saveBound(idn: Identity, studentId: string, now: Date): Promise<User> {
    const deny = async (reason: "STUDENT_ID_CHANGED" | "STUDENT_ID_TAKEN", userId: string, message: string) => {
      await this.audit.append({ action: "auth.login.denied", resourceType: "SYSTEM", detail: { reason, userId } });
      return forbidden(message, reason);
    };
    const taken = "이 학번은 이미 다른 계정에 등록되어 있습니다. 관리자에게 문의해 주세요.";
    const existing = await this.prisma.user.findUnique({ where: { sub: idn.sub } });
    if (existing?.boundStudentId && existing.boundStudentId !== studentId) {
      throw await deny("STUDENT_ID_CHANGED", existing.id, "계정에 등록된 학번과 다른 학번으로는 로그인할 수 없습니다. 관리자에게 문의해 주세요.");
    }
    const holder = await this.prisma.user.findUnique({ where: { boundStudentId: studentId }, select: { id: true, sub: true } });
    if (holder && holder.sub !== idn.sub) throw await deny("STUDENT_ID_TAKEN", holder.id, taken);

    // 가입·로그인 시각은 날짜까지만 남긴다(같은 이유: 정밀한 시각은 투표권 발급 순서와 이어 붙일 수 있다)
    const data = { name: idn.name, email: idn.email, studentId, studentIdVerified: true, boundStudentId: studentId, lastLoginAt: dayOf(now) };
    try {
      return await this.prisma.user.upsert({ where: { sub: idn.sub }, create: { sub: idn.sub, createdAt: dayOf(now), ...data }, update: data });
    } catch (e) {
      // 같은 학번으로 두 계정이 동시에 처음 로그인했다: 유일 제약이 하나만 통과시킨다
      if (!isUniqueViolation(e)) throw e;
      const other = await this.prisma.user.findUnique({ where: { boundStudentId: studentId }, select: { id: true } });
      throw await deny("STUDENT_ID_TAKEN", other?.id ?? "", taken);
    }
  }

  /**
   * 계정에 묶인 학번을 푼다(시스템 관리자). 그 계정은 다음 로그인에서 ID 토큰의 학번에 새로 묶이고,
   * 풀린 학번은 다른 계정이 쓸 수 있게 된다. 누가 누구의 묶음을 풀었는지 감사 로그에 남는다.
   */
  async resetStudentId(actorId: string, userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.findUnique({ where: { id: userId }, select: { id: true, boundStudentId: true } });
      if (!u) throw notFound("사용자를 찾을 수 없습니다.");
      await tx.user.update({ where: { id: u.id }, data: { boundStudentId: null, studentIdVerified: false } });
      await this.audit.append({ actorId, action: "user.studentid.reset", resourceType: "SYSTEM", detail: { userId: u.id, wasBound: u.boundStudentId !== null } }, tx);
    });
  }

  /** SYSTEM_ADMIN_SUBS 에 적힌 계정이 처음 로그인하면 시스템 관리자 권한을 준다. */
  private async bootstrapSystemAdmin(userId: string): Promise<void> {
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/bootstrap/" + userId}))`;
      const has = await tx.grant.findFirst({ where: { userId, role: "SYSTEM_ADMIN", resourceType: "SYSTEM" } });
      if (has) return; // 회수된 적이 있어도 다시 주지 않는다
      const g = await tx.grant.create({
        data: { userId, role: "SYSTEM_ADMIN", resourceType: "SYSTEM", grantedById: userId, note: "SYSTEM_ADMIN_SUBS", createdAt: this.clock.now() },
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
