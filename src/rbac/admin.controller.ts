import { randomBytes } from "node:crypto";
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { Prisma, ResourceType, Role } from "@prisma/client";
import { IsEnum, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { GrantDto, grantDto, UserDto } from "../auth/auth.controller.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, badRequest, conflict, forbidden, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { VisibilityService } from "../elections/visibility.js";
import { ELECTION_SCOPE_ROLES, isPermission, ORG_LOCK_KEY, type Permission, ROLE_PERMISSIONS, SYSTEM_SCOPE_ROLES } from "./permissions.js";
import { grantAllows, looksLikeOrgId, RbacService, type ResourceRef } from "./rbac.service.js";

/** 사용자를 찾을 수 있는 권한: 권한을 주는 사람과 개표 위원을 지정하는 사람 */
const USER_LOOKUP_PERMISSIONS: readonly Permission[] = ["grant.manage", "election.edit"];
/** 한 사람이 한 시간에 사용자를 찾을 수 있는 횟수. verified: 시스템 범위나 확인된 단체의 권한이 있는 사람 */
export const USER_LOOKUPS_PER_HOUR = { verified: 300, other: 30 };

export class CreateOrgRequest {
  @ApiPropertyOptional({ example: "house", description: "주소에 쓰는 짧은 이름 (영문 소문자·숫자·-). 보내지 않으면 서버가 정한다" })
  @IsOptional() @Matches(/^[a-z0-9][a-z0-9-]{1,39}$/)
  slug?: string;

  @ApiProperty({ example: "하우스연합회", description: "앞뒤 공백을 뺀 2~40자" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  name!: string;
}

export class RenameOrgRequest {
  @ApiProperty({ example: "하우스연합회", description: "앞뒤 공백을 뺀 2~40자" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  name!: string;
}

/** 단체 이름: 앞뒤 공백을 떼고 이어진 공백을 하나로. 2~40자가 아니면 400. */
function orgName(raw: string): string {
  const name = raw.trim().replace(/\s+/g, " ");
  const length = [...name].length;
  if (length < 2 || length > 40) throw badRequest("단체 이름은 2자 이상 40자 이하로 적어 주세요.", "ORG_NAME_INVALID");
  return name;
}

export class OrgDto {
  @ApiProperty() id!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: "시스템 관리자가 확인한 단체인지" }) verified!: boolean;
}

const orgDto = (o: { id: string; slug: string; name: string; verifiedAt: Date | null }): OrgDto => ({
  id: o.id, slug: o.slug, name: o.name, verified: o.verifiedAt !== null,
});

export class CreateGrantRequest {
  @ApiProperty() @IsString() @IsNotEmpty()
  userId!: string;

  @ApiPropertyOptional({ enum: Role, description: "role 과 permission 중 하나만" })
  @IsOptional() @IsEnum(Role)
  role?: Role;

  @ApiPropertyOptional({ example: "electorate.view" })
  @IsOptional() @IsString()
  permission?: string;

  @ApiProperty({ enum: ResourceType }) @IsEnum(ResourceType)
  resourceType!: ResourceType;

  @ApiPropertyOptional({ description: "SYSTEM 이면 생략" })
  @IsOptional() @IsString()
  resourceId?: string;

  @ApiPropertyOptional({ format: "date-time" })
  @IsOptional() @IsISO8601()
  expiresAt?: string;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200)
  note?: string;
}

export class GrantSubjectDto {
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) studentId!: string | null;
}

/** GET /grants 의 한 항목: 권한 부여와 받은 사람 */
export class GrantListItem extends GrantDto {
  @ApiProperty({ type: GrantSubjectDto, description: "권한을 받은 사람" }) user!: GrantSubjectDto;
  @ApiProperty({
    type: String, nullable: true, enum: ["LAST_ORG_ADMIN", "LAST_ELECTION_ADMIN", "LAST_SYSTEM_ADMIN"],
    description: "지금 회수할 수 없는 이유. 회수할 수 있으면 null",
  }) revokeBlockedBy!: string | null;
}

export class AuditEntryDto {
  @ApiProperty() seq!: string;
  @ApiProperty({ format: "date-time" }) at!: Date;
  @ApiProperty({ type: String, nullable: true }) actorId!: string | null;
  @ApiProperty() action!: string;
  @ApiProperty() resourceType!: string;
  @ApiProperty({ type: String, nullable: true }) resourceId!: string | null;
  @ApiProperty({ type: Object, nullable: true }) detail!: unknown;
  @ApiProperty() prevHash!: string;
  @ApiProperty() hash!: string;
}

export class AuditPage {
  @ApiProperty({ type: [AuditEntryDto] }) items!: AuditEntryDto[];
  @ApiProperty({ type: String, nullable: true, description: "다음 쪽을 읽을 때 after 로(order=desc 면 before 로) 넘길 값" }) next!: string | null;
}

export class AuditVerifyResponse {
  @ApiProperty() ok!: boolean;
  @ApiProperty() count!: number;
  @ApiProperty() headHash!: string;
  @ApiProperty({ type: String, nullable: true }) brokenAtSeq!: string | null;
  @ApiProperty({
    type: String, enum: ["MATCH", "MISMATCH", "SHORTER"], nullable: true,
    description: "anchorCount·anchorHash 를 보냈을 때만. 전에 적어 둔 지점의 해시가 지금도 같으면 MATCH, 다르면 MISMATCH(그 앞이 다시 쓰였다), 행이 그때보다 적으면 SHORTER",
  })
  anchor!: "MATCH" | "MISMATCH" | "SHORTER" | null;
  @ApiProperty({ description: "이 서비스의 DB 역할이 감사 로그를 고치거나 비울 수 있는가. true 이면 DB 의 트리거는 보호가 되지 못한다" })
  dbRoleCanRewrite!: boolean;
}

@ApiTags("관리")
@ApiBearerAuth()
@Controller()
export class AdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rbac: RbacService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
    private readonly visibility: VisibilityService,
  ) {}

  /**
   * 선거를 경로(`elections/:id`)가 아니라 쿼리나 본문으로 가리키는 요청도 공개 범위의 문을 먼저 지난다:
   * 볼 수 없는 선거에는 권한이 없다는 403 이 아니라 없는 선거와 같은 404 로 답한다(403 과 404 의 차이로 선거가 있는지 알 수 없도록).
   */
  private async gate(user: RequestUser, type: string | undefined, id: string | null | undefined): Promise<void> {
    if (type === "ELECTION") await this.visibility.gate(user, id ?? "");
  }

  // ── 조직 ──

  /**
   * 로그인한 사람은 누구나 단체를 만들 수 있고, 만든 사람이 그 단체의 관리자(ORG_ADMIN)가 된다.
   * 한 사람이 만들 수 있는 단체 수는 User.orgQuota(기본 10)까지이고, 더 필요하면 POST /org-quota-requests 로 요청한다.
   * 시스템 관리자는 수에 제한이 없고 관리자 권한도 자동으로 받지 않는다(명단·선거를 보지 않는다는 원칙). 필요하면 POST /grants 로 따로 준다.
   */
  @Post("orgs")
  @ApiOkResponse({ type: OrgDto })
  async createOrg(@CurrentUser() user: RequestUser, @Body() body: CreateOrgRequest): Promise<OrgDto> {
    const name = orgName(body.name);
    // 주소 이름은 단체 id 와 같은 모양이거나 이미 있는 단체의 id 와 같을 수 없다(id 로 부른 요청이 다른 단체로 가지 않게).
    if (body.slug && (looksLikeOrgId(body.slug) || (await this.prisma.organization.findUnique({ where: { id: body.slug }, select: { id: true } })))) {
      await this.audit.append({ actorId: user.id, action: "org.create.denied", resourceType: "SYSTEM", detail: { reason: "SLUG_RESERVED" } });
      throw badRequest("이 주소 이름은 쓸 수 없어요. 다른 이름을 골라 주세요.", "ORG_SLUG_RESERVED");
    }
    const sysadmin = await this.rbac.can(user.id, "org.create", { type: "SYSTEM", id: null });

    // slug 를 서버가 정할 때는 겹치면 다시 뽑는다
    for (let attempt = 0; ; attempt++) {
      const slug = body.slug ?? `org-${randomBytes(5).toString("hex")}`;
      try {
        const created = await this.prisma.$transaction(async (tx) => {
          if (!sysadmin) {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORG_LOCK_KEY}::int, hashtext(${user.id}))`;
            const { orgQuota } = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { orgQuota: true } });
            if ((await tx.organization.count({ where: { createdById: user.id, personal: false } })) >= orgQuota) return { limit: orgQuota };
          }
          const org = await tx.organization.create({ data: { slug, name, createdById: user.id } });
          const grant = sysadmin ? null : await tx.grant.create({
            data: { userId: user.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: org.id, note: "org.create", grantedById: user.id, createdAt: this.clock.now() },
          });
          await this.audit.append({
            actorId: user.id, action: "org.create", resourceType: "ORGANIZATION", resourceId: org.id,
            detail: { slug: org.slug, grantId: grant?.id ?? null },
          }, tx);
          if (grant) {
            await this.audit.append({
              actorId: user.id, action: "grant.create", resourceType: "ORGANIZATION", resourceId: org.id,
              detail: { grantId: grant.id, userId: user.id, role: grant.role, permission: null, expiresAt: null, reason: "org.create" },
            }, tx);
          }
          return org;
        });
        if ("limit" in created) {
          await this.audit.append({ actorId: user.id, action: "org.create.denied", resourceType: "SYSTEM", detail: { reason: "LIMIT", limit: created.limit } });
          throw forbidden(`단체는 ${created.limit}개까지 만들 수 있어요. 더 필요하면 한도를 늘려 달라고 요청해 주세요.`, "ORG_LIMIT");
        }
        return orgDto(created);
      } catch (e) {
        if (!isUniqueViolation(e)) throw e;
        if (body.slug) throw conflict("ORG_EXISTS", "이미 쓰고 있는 주소 이름이에요. 다른 이름을 골라 주세요.");
        if (attempt >= 4) throw conflict("ORG_EXISTS", "단체를 만들지 못했어요. 잠시 뒤에 다시 시도해 주세요.");
      }
    }
  }

  /** 단체 목록. 개인 공간은 단체가 아니므로 나오지 않는다. */
  @Get("orgs")
  @ApiOkResponse({ type: [OrgDto] })
  async listOrgs(): Promise<OrgDto[]> {
    const orgs = await this.prisma.organization.findMany({ where: { personal: false }, orderBy: { createdAt: "asc" } });
    return orgs.map(orgDto);
  }

  /**
   * 단체 이름을 바꾼다. 그 단체의 관리자(grant.manage)가 한다.
   * 확인된 단체가 이름을 바꾸면 확인 표시가 떨어진다(확인받은 이름으로 남을 사칭하지 못하게). 시스템 관리자가 바꾸면 그대로 둔다.
   */
  @Patch("orgs/:org")
  @ApiOkResponse({ type: OrgDto })
  async renameOrg(@CurrentUser() user: RequestUser, @Param("org") orgRef: string, @Body() body: RenameOrgRequest): Promise<OrgDto> {
    const org = await this.rbac.findOrg(orgRef);
    await this.rbac.require(user.id, "grant.manage", { type: "ORGANIZATION", id: org.id });
    const name = orgName(body.name);
    if (name === org.name) return orgDto(org);
    const keep = !org.verifiedAt || (await this.rbac.can(user.id, "org.verify", { type: "SYSTEM", id: null }));
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({
        where: { id: org.id },
        data: { name, ...(keep ? {} : { verifiedAt: null, verifiedById: null }) },
      });
      await this.audit.append({
        actorId: user.id, action: "org.rename", resourceType: "ORGANIZATION", resourceId: org.id,
        detail: { from: org.name, to: name, unverified: !keep },
      }, tx);
      return orgDto(updated);
    });
  }

  /** "확인된 단체" 표시. 시스템 관리자만. 이미 표시돼 있으면 그대로 돌려준다. */
  @Post("orgs/:org/verify")
  @HttpCode(200)
  @RequirePerm("org.verify", "SYSTEM")
  @ApiOkResponse({ type: OrgDto })
  async verifyOrg(@CurrentUser() user: RequestUser, @Param("org") orgRef: string): Promise<OrgDto> {
    const org = await this.rbac.findOrg(orgRef);
    if (org.verifiedAt) return orgDto(org);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({ where: { id: org.id }, data: { verifiedAt: this.clock.now(), verifiedById: user.id } });
      await this.audit.append({ actorId: user.id, action: "org.verify", resourceType: "ORGANIZATION", resourceId: org.id, detail: { slug: org.slug } }, tx);
      return orgDto(updated);
    });
  }

  @Delete("orgs/:org/verify")
  @RequirePerm("org.verify", "SYSTEM")
  @ApiOkResponse({ type: OrgDto })
  async unverifyOrg(@CurrentUser() user: RequestUser, @Param("org") orgRef: string): Promise<OrgDto> {
    const org = await this.rbac.findOrg(orgRef);
    if (!org.verifiedAt) return orgDto(org);
    return this.prisma.$transaction(async (tx) => {
      const updated = await tx.organization.update({ where: { id: org.id }, data: { verifiedAt: null, verifiedById: null } });
      await this.audit.append({ actorId: user.id, action: "org.unverify", resourceType: "ORGANIZATION", resourceId: org.id, detail: { slug: org.slug } }, tx);
      return orgDto(updated);
    });
  }

  // ── 사용자 찾기 (권한 부여·개표 위원 지정용) ──

  /**
   * 학번이나 이메일(전체 일치)로 로그인한 적이 있는 사용자를 찾는다. 권한을 주거나 개표 위원을 지정하려는 사람을 위한 것이다.
   *
   * - 권한을 줄 수 있거나(grant.manage) 선거를 고칠 수 있는(election.edit) 사람만 쓴다. 참관·감사 같은 권한으로는 쓸 수 없다.
   * - 답에는 내부 id 와 이름, 그리고 찾을 때 넣은 값만 싣는다: 학번으로 찾으면 메일을, 메일로 찾으면 학번을 알려 주지 않는다.
   * - 한 사람이 한 시간에 찾을 수 있는 횟수에 끝을 둔다. 단체는 누구나 만들 수 있으므로, 확인된 단체나 시스템 범위의 권한이
   *   없는 사람(자기가 만든 단체, 개인 공간의 선거)은 더 적게 찾을 수 있다. 학번은 한 해에 1,000개뿐이라 끝이 없으면 전부 훑을 수 있다.
   */
  @Get("users")
  @ApiOkResponse({ type: [UserDto] })
  async findUsers(@CurrentUser() user: RequestUser, @Query("studentId") studentId?: string, @Query("email") email?: string): Promise<UserDto[]> {
    const grants = (await this.rbac.activeGrants(user.id)).filter((g) => USER_LOOKUP_PERMISSIONS.some((p) => grantAllows(g, p)));
    if (grants.length === 0) {
      await this.audit.append({ actorId: user.id, action: "user.lookup.denied", resourceType: "SYSTEM" });
      throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    if (typeof studentId !== "string") studentId = undefined;
    if (typeof email !== "string") email = undefined;
    if (!studentId && !email) throw badRequest("studentId 나 email 을 지정해 주세요.");
    if ((studentId ?? "").length > 32 || (email ?? "").length > 254) throw badRequest("studentId 나 email 이 너무 깁니다.");
    const limit = (await this.onVerifiedScope(grants)) ? USER_LOOKUPS_PER_HOUR.verified : USER_LOOKUPS_PER_HOUR.other;
    const since = new Date(this.clock.now().getTime() - 3_600_000);
    const users = await this.prisma.$transaction(async (tx) => {
      // 같은 사람의 조회를 한 줄로 세운다: 동시에 여러 번 보내 횟수를 넘길 수 없도록
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/user-lookup/" + user.id}))`;
      const used = await tx.auditLog.count({ where: { actorId: user.id, action: "user.lookup", at: { gt: since } } });
      if (used >= limit) {
        // 거부 기록은 한 시간에 한 줄만 남긴다(거부된 요청으로 감사 로그를 불릴 수 없도록)
        const noted = await tx.auditLog.count({ where: { actorId: user.id, action: "user.lookup.denied", at: { gt: since } } });
        if (noted === 0) await this.audit.append({ actorId: user.id, action: "user.lookup.denied", resourceType: "SYSTEM", detail: { reason: "RATE", limit } }, tx);
        return null;
      }
      const found = await tx.user.findMany({
        where: studentId ? { studentId, studentIdVerified: true } : { email: { equals: email!.trim(), mode: "insensitive" } }, take: 10,
      });
      await this.audit.append({ actorId: user.id, action: "user.lookup", resourceType: "SYSTEM", detail: { found: found.map((u) => u.id) } }, tx);
      return found;
    });
    if (users === null) {
      throw new ApiError(429, "TOO_MANY_LOOKUPS", "사용자를 너무 자주 찾았습니다. 한 시간쯤 뒤에 다시 시도해 주세요.");
    }
    return users.map((u) => ({ id: u.id, name: u.name, email: studentId ? "" : u.email, studentId: studentId ? u.studentId : null }));
  }

  /** 이 부여들 가운데 시스템 범위이거나 확인된 단체(와 그 단체의 선거·선거 묶음)에 걸린 것이 있는가 */
  private async onVerifiedScope(grants: { resourceType: ResourceType; resourceId: string | null }[]): Promise<boolean> {
    if (grants.some((g) => g.resourceType === "SYSTEM")) return true;
    const ids = (type: ResourceType) => grants.filter((g) => g.resourceType === type && g.resourceId).map((g) => g.resourceId!);
    const [elections, events] = await Promise.all([
      this.prisma.election.findMany({ where: { id: { in: ids("ELECTION") } }, select: { orgId: true } }),
      this.prisma.electionEvent.findMany({ where: { id: { in: ids("ELECTION_EVENT") } }, select: { orgId: true } }),
    ]);
    const orgIds = [...ids("ORGANIZATION"), ...elections.map((e) => e.orgId), ...events.map((e) => e.orgId)];
    return (await this.prisma.organization.count({ where: { id: { in: orgIds }, personal: false, verifiedAt: { not: null } } })) > 0;
  }

  // ── 권한 부여 ──

  @Post("grants")
  @ApiOkResponse({ type: GrantDto })
  async createGrant(@CurrentUser() user: RequestUser, @Body() body: CreateGrantRequest): Promise<GrantDto> {
    if (!!body.role === !!body.permission) throw badRequest("role 과 permission 중 하나만 지정해 주세요.");
    if (body.permission && !isPermission(body.permission)) throw badRequest("알 수 없는 권한입니다.");
    if ((body.resourceType === "SYSTEM") !== !body.resourceId) throw badRequest("SYSTEM 이 아닌 자원에는 resourceId 가 필요합니다.");
    if (body.role === "SYSTEM_ADMIN" && body.resourceType !== "SYSTEM") throw badRequest("SYSTEM_ADMIN 은 SYSTEM 범위에만 줄 수 있습니다.");
    if (body.role && body.resourceType === "ELECTION" && !ELECTION_SCOPE_ROLES.includes(body.role)) {
      throw badRequest("선거 하나에는 선거 관리자, 자격 심사자, 참관인, 감사 역할만 줄 수 있습니다.", "ROLE_NOT_FOR_ELECTION");
    }
    if (body.role && body.resourceType === "SYSTEM" && !SYSTEM_SCOPE_ROLES.includes(body.role)) {
      throw badRequest("시스템 범위에는 시스템 관리자와 감사 역할만 줄 수 있습니다.", "ROLE_NOT_FOR_SYSTEM");
    }

    await this.gate(user, body.resourceType, body.resourceId);
    const scopes = await this.rbac.chain({ type: body.resourceType, id: body.resourceId ?? null });
    const target = scopes[0];
    await this.rbac.require(user.id, "grant.manage", target);

    // 자기 자신에게는 줄 수 없다: 권한을 넓히거나 기한을 늘리는 일은 다른 사람의 손을 거쳐야 한다.
    if (body.userId === user.id) {
      await this.audit.append({
        actorId: user.id, action: "grant.create.denied", resourceType: target.type, resourceId: target.id,
        detail: { reason: "SELF", role: body.role ?? null, permission: body.permission ?? null },
      });
      throw forbidden("자기 자신에게는 권한을 줄 수 없습니다.", "SELF_GRANT");
    }

    // 자신이 가진 것보다 큰 권한은 줄 수 없다. 예외는 sysadminMayGrant 에 적은 경우뿐이다(그러지 않으면 아무도 시작할 수 없다).
    const mine = await this.rbac.permissionsOn(user.id, target);
    const wanted: readonly Permission[] = body.role ? ROLE_PERMISSIONS[body.role] : [body.permission as Permission];
    const sysadminMay = mine.has("org.create") && !!body.role && (await this.sysadminMayGrant(body.role, target));
    if (!sysadminMay && !wanted.every((p) => mine.has(p))) {
      await this.audit.append({
        actorId: user.id, action: "grant.create.denied", resourceType: target.type, resourceId: target.id,
        detail: { reason: "EXCEEDS_OWN", role: body.role ?? null, permission: body.permission ?? null },
      });
      throw forbidden("자신이 가진 것보다 큰 권한은 줄 수 없습니다.", "GRANT_EXCEEDS_OWN");
    }

    const subject = await this.prisma.user.findUnique({ where: { id: body.userId } });
    if (!subject) throw notFound("사용자를 찾을 수 없습니다. 한 번 이상 로그인한 사용자만 지정할 수 있습니다.");
    const requested = body.expiresAt ? new Date(body.expiresAt) : null;
    if (requested && requested <= this.clock.now()) throw badRequest("만료 시각이 이미 지났습니다.");
    // 기한부 관리자는 "권한을 줄 수 있는 권한"(grant.manage)을 자기 기한 너머로 줄 수 없다: 주는 사람의 기한에 맞춰 줄인다.
    // 그러지 않으면 잠시 맡은 관리자가 기한 없는 관리자를 세워 두고 계속 남을 수 있다.
    // 선거 관리자·명단 담당처럼 grant.manage 가 없는 역할은 줄이지 않는다(임시 관리자가 연 선거도 관리자가 남아야 한다).
    const until = wanted.includes("grant.manage") ? await this.rbac.authorityUntil(user.id, ["grant.manage"], target) : null;
    const capped = until !== null && (requested === null || requested > until);
    const expiresAt = capped ? until : requested;

    return this.prisma.$transaction(async (tx) => {
      const g = await tx.grant.create({
        data: {
          userId: subject.id, role: body.role ?? null, permission: body.permission ?? null,
          resourceType: target.type, resourceId: target.id, note: body.note ?? null, expiresAt, grantedById: user.id,
          // 받은 시각은 선거 확정 시각(frozenAt)과 견주므로 같은 시계로 적는다
          createdAt: this.clock.now(),
        },
      });
      await this.audit.append({
        actorId: user.id, action: "grant.create", resourceType: target.type, resourceId: target.id,
        detail: {
          grantId: g.id, userId: subject.id, role: g.role, permission: g.permission, expiresAt: expiresAt?.toISOString() ?? null,
          ...(capped ? { cappedFrom: requested?.toISOString() ?? null } : {}),
        },
      }, tx);
      return grantDto(g);
    });
  }

  /**
   * 시스템 관리자가 자신에게 없는 권한을 줄 수 있는 경우.
   * - 시스템 범위의 시스템 관리자·감사
   * - 관리자가 한 명도 없는 단체의 단체 관리자(단체를 처음 세울 때와, 관리자가 사라진 단체를 되살릴 때)
   *
   * 이미 관리자가 있는 단체에 관리자를 더하거나 단체·선거·명단에 감사를 붙이는 일은 그 단체의 관리자가 한다.
   * 시스템 관리자가 남의 단체에 관리자를 꽂아 명부와 선거에 손댈 수 없게 하려는 것이다.
   */
  private async sysadminMayGrant(role: Role, target: ResourceRef): Promise<boolean> {
    if (target.type === "SYSTEM") return role === "SYSTEM_ADMIN" || role === "AUDITOR";
    if (target.type === "ORGANIZATION" && role === "ORG_ADMIN") return (await this.activeHolders(this.prisma, "ORG_ADMIN", target)).length === 0;
    return false;
  }

  /** 이 범위에 이 역할로 지금 유효한 부여 */
  private activeHolders(db: Tx | PrismaService, role: Role, target: ResourceRef) {
    const now = this.clock.now();
    return db.grant.findMany({
      where: { role, resourceType: target.type, resourceId: target.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      select: { id: true, expiresAt: true },
    });
  }

  /**
   * 이 부여를 회수하면 그 범위를 끝까지 맡을 관리자가 없어지는가: 다른 유효한 관리자가 없거나, 기한 없는 관리자가 이것 하나뿐일 때.
   * 기한부 관리자만 남기면 그 기한이 지난 뒤 아무도 남지 않는다.
   */
  private isLastAdmin(g: { id: string; expiresAt: Date | null }, holders: { id: string; expiresAt: Date | null }[]): boolean {
    const others = holders.filter((x) => x.id !== g.id);
    return others.length === 0 || (g.expiresAt === null && !others.some((x) => x.expiresAt === null));
  }

  @Get("grants")
  @ApiOkResponse({ type: [GrantListItem] })
  async listGrants(
    @CurrentUser() user: RequestUser,
    @Query("resourceType") resourceType?: string,
    @Query("resourceId") resourceId?: string,
  ): Promise<GrantListItem[]> {
    if (!resourceType || !(resourceType in ResourceType)) throw badRequest("resourceType 을 지정해 주세요.");
    await this.gate(user, resourceType, resourceId);
    const target = (await this.rbac.chain({ type: resourceType as ResourceType, id: resourceId ?? null }))[0];
    await this.rbac.require(user.id, "grant.manage", target);
    const now = this.clock.now();
    const grants = await this.prisma.grant.findMany({
      where: { resourceType: target.type, resourceId: target.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      orderBy: { createdAt: "asc" },
      include: { user: { select: { name: true, studentId: true } } },
    });
    // 회수하면 관리할 사람이 없어지는 권한은 화면에서 미리 막을 수 있게 알려 준다. 실제로 막는 것은 회수할 때다.
    const blocked = new Map<string, string>();
    for (const g of grants) {
      if (g.role === "ORG_ADMIN" && g.resourceType === "ORGANIZATION" && this.isLastAdmin(g, grants.filter((x) => x.role === "ORG_ADMIN"))) blocked.set(g.id, "LAST_ORG_ADMIN");
      if (g.role === "SYSTEM_ADMIN" && g.resourceType === "SYSTEM" && this.isLastAdmin(g, grants.filter((x) => x.role === "SYSTEM_ADMIN"))) blocked.set(g.id, "LAST_SYSTEM_ADMIN");
      if (g.role === "ELECTION_ADMIN" && g.resourceType === "ELECTION" && g.resourceId && (await this.otherElectionManagers(this.prisma, g.id, g.resourceId)) === 0) {
        blocked.set(g.id, "LAST_ELECTION_ADMIN");
      }
    }
    return grants.map((g) => ({ ...grantDto(g), user: { name: g.user.name, studentId: g.user.studentId }, revokeBlockedBy: blocked.get(g.id) ?? null }));
  }

  /**
   * 이 권한 말고 그 선거를 관리할 수 있는 사람의 수: 같은 선거의 다른 선거 관리자, 선거 묶음의 선거 관리자,
   * 선거를 연 단체의 단체 관리자와 선거 관리자(개인 공간의 선거에서는 만든 사람). 회수되지 않았고 만료 전인 것만 센다.
   */
  private async otherElectionManagers(db: Tx | PrismaService, grantId: string, electionId: string): Promise<number> {
    const e = await db.election.findUnique({ where: { id: electionId }, select: { orgId: true, eventId: true } });
    if (!e) return 0;
    const now = this.clock.now();
    return db.grant.count({
      where: {
        id: { not: grantId }, revokedAt: null, AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }],
        OR: [
          { role: "ELECTION_ADMIN", resourceType: "ELECTION", resourceId: electionId },
          ...(e.eventId ? [{ role: "ELECTION_ADMIN" as const, resourceType: "ELECTION_EVENT" as const, resourceId: e.eventId }] : []),
          { role: { in: ["ORG_ADMIN", "ELECTION_ADMIN"] }, resourceType: "ORGANIZATION", resourceId: e.orgId },
        ],
      },
    });
  }

  @Delete("grants/:id")
  @HttpCode(204)
  async revokeGrant(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<void> {
    const g = await this.prisma.grant.findUnique({ where: { id } });
    if (!g || g.revokedAt) throw notFound("권한 부여를 찾을 수 없습니다.");
    await this.rbac.require(user.id, "grant.manage", { type: g.resourceType, id: g.resourceId });
    await this.prisma.$transaction(async (tx) => {
      // 단체의 마지막 관리자는 회수할 수 없다. 관리자가 없는 단체는 누구도 관리할 수 없게 되기 때문이다.
      if (g.role === "ORG_ADMIN" && g.resourceType === "ORGANIZATION") {
        // 두 관리자가 동시에 서로를 회수해 둘 다 사라지는 일을 막으려고 단체별로 한 줄로 세운다.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/org-admins/" + g.resourceId}))`;
        // 기한 없는 관리자가 하나는 남아야 한다: 기한부 관리자만 남기고 나가면(또는 쫓아내면) 그 기한 뒤에는 아무도 없다.
        if (this.isLastAdmin(g, await this.activeHolders(tx, "ORG_ADMIN", { type: g.resourceType, id: g.resourceId }))) {
          throw conflict("LAST_ORG_ADMIN", "단체의 마지막 관리자는 회수할 수 없습니다. 다른 관리자를 먼저 지정해 주세요.");
        }
      }
      // 시스템 관리자도 마지막 한 명은 회수할 수 없다. 아무도 없으면 단체 확인도, 전체 감사 로그도, 관리자 없는 단체를 되살리는 일도 할 수 없다.
      if (g.role === "SYSTEM_ADMIN" && g.resourceType === "SYSTEM") {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/system-admins"}))`;
        if (this.isLastAdmin(g, await this.activeHolders(tx, "SYSTEM_ADMIN", { type: "SYSTEM", id: null }))) {
          throw conflict("LAST_SYSTEM_ADMIN", "마지막 시스템 관리자는 회수할 수 없습니다. 다른 시스템 관리자를 먼저 지정해 주세요.");
        }
      }
      // 선거의 마지막 관리자도 회수할 수 없다. 다만 그 선거를 연 단체에 관리자가 있으면 그 사람이 이어서 관리할 수 있으므로 회수된다.
      if (g.role === "ELECTION_ADMIN" && g.resourceType === "ELECTION" && g.resourceId) {
        const e = await tx.election.findUnique({ where: { id: g.resourceId }, select: { orgId: true } });
        // 단체 관리자 회수와 같은 줄에 세운다: 단체 관리자와 선거 관리자를 동시에 회수해 아무도 남지 않는 일을 막는다.
        if (e) await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${"gpyo/org-admins/" + e.orgId}))`;
        if (e && (await this.otherElectionManagers(tx, g.id, g.resourceId)) === 0) {
          throw conflict("LAST_ELECTION_ADMIN", "선거의 마지막 관리자는 회수할 수 없습니다. 다른 관리자를 먼저 지정해 주세요.");
        }
      }
      await tx.grant.update({ where: { id }, data: { revokedAt: this.clock.now() } });
      await this.audit.append({
        actorId: user.id, action: "grant.revoke", resourceType: g.resourceType, resourceId: g.resourceId,
        detail: { grantId: g.id, userId: g.userId },
      }, tx);
    });
  }

  // ── 감사 로그 ──

  /**
   * 감사 로그. electionId 를 주면 그 선거의 기록만(그 선거의 audit.view 필요), 없으면 전체(시스템 범위의 audit.view 필요).
   * 읽은 사실은 기록하지 않는다(읽기가 로그를 늘리면 체인 대조가 번거로워진다).
   * 기본은 오래된 것부터(after 뒤의 것). order=desc 면 최근 것부터(before 앞의 것).
   */
  @Get("audit")
  @ApiOkResponse({ type: AuditPage })
  async listAudit(
    @CurrentUser() user: RequestUser,
    @Query("electionId") electionId?: string,
    @Query("after") after?: string,
    @Query("limit") limit?: string,
    @Query("order") order?: string,
    @Query("before") before?: string,
  ): Promise<AuditPage> {
    if (electionId) await this.gate(user, "ELECTION", electionId);
    await this.rbac.require(user.id, "audit.view", electionId ? { type: "ELECTION", id: electionId } : { type: "SYSTEM", id: null });
    const take = Math.min(Math.max(Number(limit) || 100, 1), 500);
    if (after !== undefined && !/^\d+$/.test(after)) throw badRequest("after 는 숫자여야 합니다.");
    if (before !== undefined && !/^\d+$/.test(before)) throw badRequest("before 는 숫자여야 합니다.");
    if (order !== undefined && order !== "asc" && order !== "desc") throw badRequest("order 는 asc 또는 desc 여야 합니다.");
    const seq: Prisma.BigIntFilter = {
      ...(after !== undefined ? { gt: BigInt(after) } : {}),
      ...(before !== undefined ? { lt: BigInt(before) } : {}),
    };
    const where: Prisma.AuditLogWhereInput = {
      ...(electionId ? { resourceType: "ELECTION", resourceId: electionId } : {}),
      ...(after !== undefined || before !== undefined ? { seq } : {}),
    };
    const rows = await this.prisma.auditLog.findMany({ where, orderBy: { seq: order ?? "asc" }, take });
    return {
      items: rows.map((r) => ({ ...r, seq: r.seq.toString() })),
      next: rows.length === take ? rows[rows.length - 1].seq.toString() : null,
    };
  }

  /**
   * 체인 전체를 다시 계산한다. 응답의 count 와 headHash 를 DB 밖에 적어 두었다가(고정점) 나중에 anchorCount·anchorHash 로 보내면,
   * 그 지점까지가 그때와 같은지도 알려 준다. 체인만으로는 DB 를 고칠 수 있는 사람이 전부 다시 계산해 넣은 것을 알 수 없다.
   */
  @Get("audit/verify")
  @RequirePerm("audit.view", "SYSTEM")
  @ApiOkResponse({ type: AuditVerifyResponse })
  verifyAudit(@Query("anchorCount") anchorCount?: string, @Query("anchorHash") anchorHash?: string): Promise<AuditVerifyResponse> {
    if (anchorCount === undefined && anchorHash === undefined) return this.audit.verify();
    if (!/^\d{1,15}$/.test(anchorCount ?? "") || !/^[0-9a-f]{64}$/.test(anchorHash ?? "")) {
      throw badRequest("anchorCount(숫자)와 anchorHash(16진 64자)를 함께 보내야 합니다.");
    }
    return this.audit.verify({ count: Number(anchorCount), hash: anchorHash! });
  }
}
