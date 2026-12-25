import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import type { OrgQuotaRequest } from "@prisma/client";
import { IsInt, IsNotEmpty, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { badRequest, conflict, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService } from "../common/prisma.service.js";
import { ORG_LOCK_KEY } from "./permissions.js";
import { RbacService } from "./rbac.service.js";

/** 요청으로 받을 수 있는 가장 큰 한도 */
export const ORG_QUOTA_MAX = 100;
const RECENT_DECIDED = 30;

export class QuotaRequestBody {
  @ApiProperty({ description: "왜 더 필요한지. 앞뒤 공백을 뺀 1~500자" })
  @IsString() @IsNotEmpty() @MaxLength(500)
  reason!: string;

  @ApiProperty({ description: `바라는 한도. 지금 한도보다 크고 ${ORG_QUOTA_MAX} 이하` })
  @IsInt() @Min(1) @Max(ORG_QUOTA_MAX)
  requested!: number;
}

export class QuotaApproveBody {
  @ApiPropertyOptional({ description: "요청한 수보다 적게 줄 때. 지금 한도보다 크고 요청한 수 이하" })
  @IsOptional() @IsInt() @Min(1) @Max(ORG_QUOTA_MAX)
  granted?: number;

  @ApiPropertyOptional() @IsOptional() @IsString() @MaxLength(200)
  note?: string;
}

export class QuotaRejectBody {
  @ApiProperty({ description: "돌려보내는 이유. 요청한 사람에게 보인다" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  note!: string;
}

export class QuotaRequestDto {
  @ApiProperty() id!: string;
  @ApiProperty() reason!: string;
  @ApiProperty() requested!: number;
  @ApiProperty({ enum: ["PENDING", "APPROVED", "REJECTED"] }) status!: string;
  @ApiProperty({ type: Number, nullable: true, description: "승인하면서 정한 한도" }) granted!: number | null;
  @ApiProperty({ type: String, nullable: true }) note!: string | null;
  @ApiProperty({ format: "date-time" }) createdAt!: Date;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) decidedAt!: Date | null;
}

export class MyQuotaDto {
  @ApiProperty({ description: "만들 수 있는 단체 수" }) quota!: number;
  @ApiProperty({ description: "지금까지 만든 단체 수" }) used!: number;
  @ApiProperty({ description: "시스템 관리자는 한도가 없다" }) unlimited!: boolean;
  @ApiProperty({ description: "요청할 수 있는 가장 큰 한도" }) max!: number;
  @ApiProperty({ type: QuotaRequestDto, nullable: true, description: "가장 최근에 낸 요청" }) request!: QuotaRequestDto | null;
}

export class QuotaRequesterDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) studentId!: string | null;
  @ApiProperty({ description: "지금 한도" }) quota!: number;
  @ApiProperty({ description: "지금까지 만든 단체 수" }) used!: number;
}

export class QuotaReviewItem extends QuotaRequestDto {
  @ApiProperty({ type: QuotaRequesterDto }) user!: QuotaRequesterDto;
}

const dto = (r: OrgQuotaRequest): QuotaRequestDto => ({
  id: r.id, reason: r.reason, requested: r.requested, status: r.status, granted: r.granted, note: r.note,
  createdAt: r.createdAt, decidedAt: r.decidedAt,
});

/** 단체 수 한도를 늘려 달라는 요청과 그 심사. 사유와 처리 메모는 감사 로그에 적지 않는다. */
@ApiTags("관리")
@ApiBearerAuth()
@Controller()
export class OrgQuotaController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rbac: RbacService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  private unlimited(userId: string): Promise<boolean> {
    return this.rbac.can(userId, "org.create", { type: "SYSTEM", id: null });
  }

  /** 내 한도와 쓴 수, 가장 최근에 낸 요청 */
  @Get("org-quota-requests/mine")
  @ApiOkResponse({ type: MyQuotaDto })
  async mine(@CurrentUser() user: RequestUser): Promise<MyQuotaDto> {
    const [me, used, last, unlimited] = await Promise.all([
      this.prisma.user.findUniqueOrThrow({ where: { id: user.id }, select: { orgQuota: true } }),
      this.prisma.organization.count({ where: { createdById: user.id, personal: false } }),
      this.prisma.orgQuotaRequest.findFirst({ where: { userId: user.id }, orderBy: { createdAt: "desc" } }),
      this.unlimited(user.id),
    ]);
    return { quota: me.orgQuota, used, unlimited, max: ORG_QUOTA_MAX, request: last ? dto(last) : null };
  }

  /** 한도를 늘려 달라고 요청한다. 대기 중인 요청은 한 사람에 하나뿐이다. */
  @Post("org-quota-requests")
  @ApiOkResponse({ type: QuotaRequestDto })
  async create(@CurrentUser() user: RequestUser, @Body() body: QuotaRequestBody): Promise<QuotaRequestDto> {
    const reason = body.reason.trim();
    if (!reason) throw badRequest("왜 더 필요한지 적어 주세요.", "QUOTA_REASON_REQUIRED");
    if (await this.unlimited(user.id)) throw conflict("QUOTA_NOT_NEEDED", "시스템 관리자는 단체 수에 한도가 없어요.");
    try {
      return await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORG_LOCK_KEY}::int, hashtext(${user.id}))`;
        const { orgQuota } = await tx.user.findUniqueOrThrow({ where: { id: user.id }, select: { orgQuota: true } });
        if (orgQuota >= ORG_QUOTA_MAX) throw conflict("QUOTA_AT_MAX", `한도는 ${ORG_QUOTA_MAX}개까지만 늘릴 수 있어요.`);
        if (body.requested <= orgQuota) throw badRequest(`지금 한도(${orgQuota}개)보다 큰 수를 적어 주세요.`, "QUOTA_NOT_HIGHER");
        if (await tx.orgQuotaRequest.findFirst({ where: { userId: user.id, status: "PENDING" }, select: { id: true } }))
          throw conflict("QUOTA_REQUEST_PENDING", "이미 낸 요청이 처리되기를 기다리고 있어요.");
        const r = await tx.orgQuotaRequest.create({ data: { userId: user.id, reason, requested: body.requested, createdAt: this.clock.now() } });
        await this.audit.append({ actorId: user.id, action: "org.quota.request", resourceType: "SYSTEM", detail: { requestId: r.id, requested: r.requested, quota: orgQuota } }, tx);
        return dto(r);
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("QUOTA_REQUEST_PENDING", "이미 낸 요청이 처리되기를 기다리고 있어요.");
      throw e;
    }
  }

  /** 시스템 관리자: 대기 중인 요청 전부(오래된 것부터)와 최근에 처리한 것 */
  @Get("org-quota-requests")
  @RequirePerm("org.quota", "SYSTEM")
  @ApiOkResponse({ type: [QuotaReviewItem] })
  async list(): Promise<QuotaReviewItem[]> {
    const [pending, decided] = await Promise.all([
      this.prisma.orgQuotaRequest.findMany({ where: { status: "PENDING" }, orderBy: { createdAt: "asc" } }),
      this.prisma.orgQuotaRequest.findMany({ where: { status: { not: "PENDING" } }, orderBy: { decidedAt: "desc" }, take: RECENT_DECIDED }),
    ]);
    const rows = [...pending, ...decided];
    const ids = [...new Set(rows.map((r) => r.userId))];
    const [users, counts] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, studentId: true, orgQuota: true } }),
      this.prisma.organization.groupBy({ by: ["createdById"], where: { createdById: { in: ids }, personal: false }, _count: { _all: true } }),
    ]);
    const used = new Map(counts.map((c) => [c.createdById, c._count._all]));
    const byId = new Map(users.map((u) => [u.id, u]));
    return rows.map((r) => {
      const u = byId.get(r.userId);
      return { ...dto(r), user: { id: r.userId, name: u?.name ?? "", studentId: u?.studentId ?? null, quota: u?.orgQuota ?? 0, used: used.get(r.userId) ?? 0 } };
    });
  }

  /** 승인: 요청한 사람의 한도를 요청한 수(또는 granted)로 올린다. */
  @Post("org-quota-requests/:id/approve")
  @HttpCode(200)
  @RequirePerm("org.quota", "SYSTEM")
  @ApiOkResponse({ type: QuotaRequestDto })
  approve(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: QuotaApproveBody): Promise<QuotaRequestDto> {
    return this.decide(user, id, { approve: true, granted: body.granted, note: body.note?.trim() || null });
  }

  /** 반려: 이유를 적어야 한다. 한도는 그대로다. */
  @Post("org-quota-requests/:id/reject")
  @HttpCode(200)
  @RequirePerm("org.quota", "SYSTEM")
  @ApiOkResponse({ type: QuotaRequestDto })
  reject(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: QuotaRejectBody): Promise<QuotaRequestDto> {
    const note = body.note.trim();
    if (!note) throw badRequest("돌려보내는 이유를 적어 주세요.", "QUOTA_NOTE_REQUIRED");
    return this.decide(user, id, { approve: false, note });
  }

  private decide(user: RequestUser, id: string, d: { approve: boolean; granted?: number; note: string | null }): Promise<QuotaRequestDto> {
    return this.prisma.$transaction(async (tx) => {
      const found = await tx.orgQuotaRequest.findUnique({ where: { id }, select: { userId: true } });
      if (!found) throw notFound("요청을 찾을 수 없습니다.");
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ORG_LOCK_KEY}::int, hashtext(${found.userId}))`;
      const r = await tx.orgQuotaRequest.findUniqueOrThrow({ where: { id } });
      if (r.status !== "PENDING") throw conflict("QUOTA_REQUEST_DECIDED", "이미 처리한 요청이에요.");
      const now = this.clock.now();
      if (!d.approve) {
        const done = await tx.orgQuotaRequest.update({ where: { id }, data: { status: "REJECTED", note: d.note, decidedById: user.id, decidedAt: now } });
        await this.audit.append({ actorId: user.id, action: "org.quota.reject", resourceType: "SYSTEM", detail: { requestId: id, userId: r.userId, requested: r.requested } }, tx);
        return dto(done);
      }
      const { orgQuota } = await tx.user.findUniqueOrThrow({ where: { id: r.userId }, select: { orgQuota: true } });
      const granted = d.granted ?? r.requested;
      if (granted > r.requested) throw badRequest("요청한 수보다 많이 줄 수는 없어요.", "QUOTA_GRANT_INVALID");
      if (granted <= orgQuota) throw badRequest(`지금 한도(${orgQuota}개)보다 큰 수여야 해요.`, "QUOTA_GRANT_INVALID");
      await tx.user.update({ where: { id: r.userId }, data: { orgQuota: granted } });
      const done = await tx.orgQuotaRequest.update({ where: { id }, data: { status: "APPROVED", granted, note: d.note, decidedById: user.id, decidedAt: now } });
      await this.audit.append({
        actorId: user.id, action: "org.quota.approve", resourceType: "SYSTEM",
        detail: { requestId: id, userId: r.userId, requested: r.requested, granted, from: orgQuota },
      }, tx);
      return dto(done);
    });
  }
}
