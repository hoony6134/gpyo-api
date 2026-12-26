import { randomBytes } from "node:crypto";
import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { Prisma, ResourceType, Role } from "@prisma/client";
import { IsEnum, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { GrantDto, grantDto, UserDto } from "../auth/auth.controller.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { badRequest, conflict, forbidden, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { ELECTION_SCOPE_ROLES, isPermission, ORG_LOCK_KEY, ROLE_PERMISSIONS } from "./permissions.js";
import { looksLikeOrgId, RbacService } from "./rbac.service.js";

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
    type: String, nullable: true, enum: ["LAST_ORG_ADMIN", "LAST_ELECTION_ADMIN"],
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
  ) {}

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
            data: { userId: user.id, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: org.id, note: "org.create", grantedById: user.id },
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

  /** 학번이나 이메일(전체 일치)로 로그인한 적이 있는 사용자를 찾는다. 어떤 권한이든 하나라도 가진 사람만 쓸 수 있다. */
  @Get("users")
  @ApiOkResponse({ type: [UserDto] })
  async findUsers(@CurrentUser() user: RequestUser, @Query("studentId") studentId?: string, @Query("email") email?: string): Promise<UserDto[]> {
    if ((await this.rbac.activeGrants(user.id)).length === 0) {
      await this.audit.append({ actorId: user.id, action: "user.lookup.denied", resourceType: "SYSTEM" });
      throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    if (!studentId && !email) throw badRequest("studentId 나 email 을 지정해 주세요.");
    const users = await this.prisma.user.findMany({
      where: studentId ? { studentId, studentIdVerified: true } : { email: { equals: email!.trim(), mode: "insensitive" } }, take: 10,
    });
    await this.audit.append({ actorId: user.id, action: "user.lookup", resourceType: "SYSTEM", detail: { found: users.map((u) => u.id) } });
    return users.map((u) => ({ id: u.id, name: u.name, email: u.email, studentId: u.studentId }));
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

    const scopes = await this.rbac.chain({ type: body.resourceType, id: body.resourceId ?? null });
    const target = scopes[0];
    await this.rbac.require(user.id, "grant.manage", target);

    // 자신이 가진 것보다 큰 권한은 줄 수 없다. 예외: 시스템 관리자는 조직 관리자·감사를 지정할 수 있다(그러지 않으면 아무도 시작할 수 없다).
    const mine = await this.rbac.permissionsOn(user.id, target);
    const wanted = body.role ? ROLE_PERMISSIONS[body.role] : [body.permission!];
    const sysadminMay = mine.has("org.create") && (body.role === "ORG_ADMIN" || body.role === "AUDITOR" || body.role === "SYSTEM_ADMIN");
    if (!sysadminMay && !wanted.every((p) => mine.has(p))) {
      await this.audit.append({
        actorId: user.id, action: "grant.create.denied", resourceType: target.type, resourceId: target.id,
        detail: { reason: "EXCEEDS_OWN", role: body.role ?? null, permission: body.permission ?? null },
      });
      throw forbidden("자신이 가진 것보다 큰 권한은 줄 수 없습니다.", "GRANT_EXCEEDS_OWN");
    }

    const subject = await this.prisma.user.findUnique({ where: { id: body.userId } });
    if (!subject) throw notFound("사용자를 찾을 수 없습니다. 한 번 이상 로그인한 사용자만 지정할 수 있습니다.");
    const expiresAt = body.expiresAt ? new Date(body.expiresAt) : null;
    if (expiresAt && expiresAt <= this.clock.now()) throw badRequest("만료 시각이 이미 지났습니다.");

    return this.prisma.$transaction(async (tx) => {
      const g = await tx.grant.create({
        data: {
          userId: subject.id, role: body.role ?? null, permission: body.permission ?? null,
          resourceType: target.type, resourceId: target.id, note: body.note ?? null, expiresAt, grantedById: user.id,
        },
      });
      await this.audit.append({
        actorId: user.id, action: "grant.create", resourceType: target.type, resourceId: target.id,
        detail: { grantId: g.id, userId: subject.id, role: g.role, permission: g.permission, expiresAt: expiresAt?.toISOString() ?? null },
      }, tx);
      return grantDto(g);
    });
  }

  @Get("grants")
  @ApiOkResponse({ type: [GrantListItem] })
  async listGrants(
    @CurrentUser() user: RequestUser,
    @Query("resourceType") resourceType?: string,
    @Query("resourceId") resourceId?: string,
  ): Promise<GrantListItem[]> {
    if (!resourceType || !(resourceType in ResourceType)) throw badRequest("resourceType 을 지정해 주세요.");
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
      if (g.role === "ORG_ADMIN" && g.resourceType === "ORGANIZATION" && grants.filter((x) => x.role === "ORG_ADMIN").length === 1) blocked.set(g.id, "LAST_ORG_ADMIN");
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
        const now = this.clock.now();
        const others = await tx.grant.count({
          where: {
            id: { not: g.id }, role: "ORG_ADMIN", resourceType: "ORGANIZATION", resourceId: g.resourceId,
            revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
          },
        });
        if (others === 0) {
          throw conflict("LAST_ORG_ADMIN", "단체의 마지막 관리자는 회수할 수 없습니다. 다른 관리자를 먼저 지정해 주세요.");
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

  /** 체인 전체를 다시 계산한다. */
  @Get("audit/verify")
  @RequirePerm("audit.view", "SYSTEM")
  @ApiOkResponse({ type: AuditVerifyResponse })
  verifyAudit(): Promise<AuditVerifyResponse> {
    return this.audit.verify();
  }
}
