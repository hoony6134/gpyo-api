import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { Prisma, ResourceType, Role } from "@prisma/client";
import { IsEnum, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { GrantDto, grantDto, UserDto } from "../auth/auth.controller.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { badRequest, conflict, forbidden, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService } from "../common/prisma.service.js";
import { isPermission, ROLE_PERMISSIONS } from "./permissions.js";
import { RbacService } from "./rbac.service.js";

export class CreateOrgRequest {
  @ApiProperty({ example: "house", description: "주소에 쓰는 짧은 이름 (영문 소문자·숫자·-)" })
  @Matches(/^[a-z0-9][a-z0-9-]{1,39}$/)
  slug!: string;

  @ApiProperty({ example: "하우스연합회" })
  @IsString() @IsNotEmpty() @MaxLength(100)
  name!: string;
}

export class OrgDto {
  @ApiProperty() id!: string;
  @ApiProperty() slug!: string;
  @ApiProperty() name!: string;
}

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
  @ApiProperty({ type: String, nullable: true, description: "다음 쪽을 읽을 때 after 로 넘길 값" }) next!: string | null;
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

  @Post("orgs")
  @RequirePerm("org.create", "SYSTEM")
  @ApiOkResponse({ type: OrgDto })
  async createOrg(@CurrentUser() user: RequestUser, @Body() body: CreateOrgRequest): Promise<OrgDto> {
    try {
      return await this.prisma.$transaction(async (tx) => {
        const org = await tx.organization.create({ data: { slug: body.slug, name: body.name } });
        await this.audit.append({ actorId: user.id, action: "org.create", resourceType: "ORGANIZATION", resourceId: org.id, detail: { slug: org.slug } }, tx);
        return { id: org.id, slug: org.slug, name: org.name };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("ORG_EXISTS", "같은 slug 의 조직이 이미 있습니다.");
      throw e;
    }
  }

  @Get("orgs")
  @ApiOkResponse({ type: [OrgDto] })
  async listOrgs(): Promise<OrgDto[]> {
    const orgs = await this.prisma.organization.findMany({ orderBy: { createdAt: "asc" } });
    return orgs.map((o) => ({ id: o.id, slug: o.slug, name: o.name }));
  }

  // ── 사용자 찾기 (권한 부여·개표 위원 지정용) ──

  /** 학번으로 로그인한 적이 있는 사용자를 찾는다. 어떤 권한이든 하나라도 가진 사람만 쓸 수 있다. */
  @Get("users")
  @ApiOkResponse({ type: [UserDto] })
  async findUsers(@CurrentUser() user: RequestUser, @Query("studentId") studentId?: string): Promise<UserDto[]> {
    if ((await this.rbac.activeGrants(user.id)).length === 0) {
      await this.audit.append({ actorId: user.id, action: "user.lookup.denied", resourceType: "SYSTEM" });
      throw forbidden("이 작업을 할 권한이 없습니다.");
    }
    if (!studentId) throw badRequest("studentId 를 지정해 주세요.");
    const users = await this.prisma.user.findMany({ where: { studentId, studentIdVerified: true }, take: 10 });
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
  @ApiOkResponse({ type: [GrantDto] })
  async listGrants(
    @CurrentUser() user: RequestUser,
    @Query("resourceType") resourceType?: string,
    @Query("resourceId") resourceId?: string,
  ): Promise<GrantDto[]> {
    if (!resourceType || !(resourceType in ResourceType)) throw badRequest("resourceType 을 지정해 주세요.");
    const target = (await this.rbac.chain({ type: resourceType as ResourceType, id: resourceId ?? null }))[0];
    await this.rbac.require(user.id, "grant.manage", target);
    const now = this.clock.now();
    const grants = await this.prisma.grant.findMany({
      where: { resourceType: target.type, resourceId: target.id, revokedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
      orderBy: { createdAt: "asc" },
    });
    return grants.map(grantDto);
  }

  @Delete("grants/:id")
  @HttpCode(204)
  async revokeGrant(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<void> {
    const g = await this.prisma.grant.findUnique({ where: { id } });
    if (!g || g.revokedAt) throw notFound("권한 부여를 찾을 수 없습니다.");
    await this.rbac.require(user.id, "grant.manage", { type: g.resourceType, id: g.resourceId });
    await this.prisma.$transaction(async (tx) => {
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
   */
  @Get("audit")
  @ApiOkResponse({ type: AuditPage })
  async listAudit(
    @CurrentUser() user: RequestUser,
    @Query("electionId") electionId?: string,
    @Query("after") after?: string,
    @Query("limit") limit?: string,
  ): Promise<AuditPage> {
    await this.rbac.require(user.id, "audit.view", electionId ? { type: "ELECTION", id: electionId } : { type: "SYSTEM", id: null });
    const take = Math.min(Math.max(Number(limit) || 100, 1), 500);
    if (after !== undefined && !/^\d+$/.test(after)) throw badRequest("after 는 숫자여야 합니다.");
    const where: Prisma.AuditLogWhereInput = {
      ...(electionId ? { resourceType: "ELECTION", resourceId: electionId } : {}),
      ...(after !== undefined ? { seq: { gt: BigInt(after) } } : {}),
    };
    const rows = await this.prisma.auditLog.findMany({ where, orderBy: { seq: "asc" }, take });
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
