import { Body, Controller, Get, Param, Post, Query, UploadedFile, UseInterceptors } from "@nestjs/common";
import { FileInterceptor } from "@nestjs/platform-express";
import { ApiBearerAuth, ApiBody, ApiConsumes, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { sha256Hex } from "../common/canonical.js";
import { AppConfig } from "../common/config.js";
import { badRequest, conflict, notFound } from "../common/errors.js";
import { isForeignKeyViolation, isUniqueViolation, PrismaService } from "../common/prisma.service.js";
import { RbacService } from "../rbac/rbac.service.js";
import { groupName } from "./group-name.js";
import { categoryCounts, contentHash, diffMembers, MAX_ROWS, type Member, type RawRow, REJECT_REASONS, type Rejected, summaryText, validateRows } from "./roster-parser.js";
import { isTemplateId, readFile, readText, TEMPLATE_IDS, type TemplateId } from "./templates.js";

export class CreateGroupRequest {
  @ApiProperty({ example: "2026-2 G하우스 거주자" })
  @IsString() @IsNotEmpty() @MaxLength(100)
  name!: string;
}

export class GroupDto {
  @ApiProperty() id!: string;
  @ApiProperty() orgId!: string;
  @ApiProperty() name!: string;
  @ApiPropertyOptional({ type: Number, nullable: true, description: "가장 최근 버전 번호" }) latestVersion?: number | null;
}

export class RosterRowDto {
  @ApiProperty({ example: "20255001" }) studentId!: string;
  @ApiProperty({ example: "김지스트" }) name!: string;
  @ApiPropertyOptional() email?: string;
  @ApiPropertyOptional({ example: "G" }) category?: string;
}

export class RosterJsonUpload {
  @ApiPropertyOptional({ type: [RosterRowDto], description: "이미 나눈 행 (기본 양식)" }) rows?: RosterRowDto[];
  @ApiPropertyOptional({ description: "엑셀에서 복사해 붙여 넣은 글(탭이나 쉼표로 나뉜 표). 머리글 행을 포함해야 한다" }) text?: string;
  @ApiPropertyOptional({ enum: TEMPLATE_IDS, description: "양식. 보내지 않으면 머리글을 보고 고른다. 쿼리로 보내도 된다" }) template?: string;
}

export class RejectedRowDto {
  @ApiProperty({ description: "파일에서 보이는 행 번호 (JSON 이면 1부터 센 순서)" }) row!: number;
  @ApiPropertyOptional({ example: "A동 G315호", description: "하우스 거주자 양식에서 그 칸이 있는 호실" }) label?: string;
  @ApiProperty({ enum: REJECT_REASONS }) reason!: string;
  @ApiProperty() message!: string;
}

export class ChangesDto {
  @ApiProperty() added!: number;
  @ApiProperty() removed!: number;
  @ApiProperty({ description: "이름·분류가 바뀌었거나 메일이 다른 주소로 바뀐 사람" }) changed!: number;
  @ApiProperty({ description: "다른 것은 그대로인데 메일만 비게 된 사람 (메일 열 없이 다시 올린 경우)" }) emailCleared!: number;
}

export class CategoryCountDto {
  @ApiProperty({ type: String, nullable: true, example: "G", description: "분류. 없으면 null" }) category!: string | null;
  @ApiProperty() count!: number;
}

export class VersionUploadResponse {
  @ApiProperty({ type: Number, nullable: true, description: "새 버전 번호. dryRun 이면 null" }) version!: number | null;
  @ApiProperty({ type: String, nullable: true }) versionId!: string | null;
  @ApiProperty() memberCount!: number;
  @ApiProperty({ example: "+31, −9", description: "앞 버전과 비교한 변경 요약" }) summary!: string;
  @ApiProperty({ type: ChangesDto }) changes!: ChangesDto;
  @ApiProperty({ description: "학번순 [학번, 이름, 메일, 분류] 배열 JSON 의 SHA-256" }) contentHash!: string;
  @ApiProperty({ type: [RejectedRowDto] }) rejected!: RejectedRowDto[];
  @ApiProperty({ enum: TEMPLATE_IDS, description: "이 명단을 읽은 양식" }) template!: string;
  @ApiProperty({ enum: TEMPLATE_IDS, nullable: true, description: "머리글을 보고 알아낸 양식. JSON 행으로 올렸으면 null" }) detected!: string | null;
  @ApiProperty({ type: Number, nullable: true, description: "읽은 호실 수 (하우스 거주자 양식). 다른 양식은 null" }) rooms!: number | null;
  @ApiProperty({ type: [CategoryCountDto], description: "분류별 인원 (하우스 거주자 양식이면 하우스별)" }) categories!: CategoryCountDto[];
}

export class VersionDto {
  @ApiProperty() id!: string;
  @ApiProperty() version!: number;
  @ApiProperty() source!: string;
  @ApiProperty({ type: String, nullable: true }) fileName!: string | null;
  @ApiProperty() memberCount!: number;
  @ApiProperty() contentHash!: string;
  @ApiProperty({ type: String, nullable: true }) summary!: string | null;
  @ApiProperty({ format: "date-time" }) createdAt!: Date;
  @ApiProperty({ type: [CategoryCountDto], description: "분류별 인원. 분류가 없는 명단이면 빈 배열" }) categories!: CategoryCountDto[];
}

export class MemberDto {
  @ApiProperty() studentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) email!: string | null;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
}

export class MembersPage {
  @ApiProperty({ type: [MemberDto] }) items!: MemberDto[];
  @ApiProperty() total!: number;
  @ApiProperty() page!: number;
  @ApiProperty() pageSize!: number;
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;

@ApiTags("명단")
@ApiBearerAuth()
@Controller()
export class RostersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly rbac: RbacService,
    private readonly audit: AuditService,
    private readonly config: AppConfig,
  ) {}

  @Post("orgs/:org/groups")
  @RequirePerm("group.manage", "ORGANIZATION", "org")
  @ApiOkResponse({ type: GroupDto })
  async createGroup(@CurrentUser() user: RequestUser, @Param("org") orgRef: string, @Body() body: CreateGroupRequest): Promise<GroupDto> {
    const org = await this.rbac.findOrg(orgRef);
    const name = groupName(body.name);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const g = await tx.group.create({ data: { orgId: org.id, name } });
        await this.audit.append({ actorId: user.id, action: "group.create", resourceType: "GROUP", resourceId: g.id, detail: { orgId: org.id } }, tx);
        return { id: g.id, orgId: g.orgId, name: g.name, latestVersion: null };
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("GROUP_EXISTS", "같은 이름의 명단이 이미 있습니다.");
      throw e;
    }
  }

  @Get("orgs/:org/groups")
  @RequirePerm("group.use", "ORGANIZATION", "org")
  @ApiOkResponse({ type: [GroupDto] })
  async listGroups(@Param("org") orgRef: string): Promise<GroupDto[]> {
    const org = await this.rbac.findOrg(orgRef);
    const groups = await this.prisma.group.findMany({
      where: { orgId: org.id },
      orderBy: { createdAt: "asc" },
      include: { versions: { orderBy: { version: "desc" }, take: 1, select: { version: true } } },
    });
    return groups.map((g) => ({ id: g.id, orgId: g.orgId, name: g.name, latestVersion: g.versions[0]?.version ?? null }));
  }

  @Get("groups/:id/versions")
  @RequirePerm("group.use", "GROUP", "id")
  @ApiOkResponse({ type: [VersionDto] })
  async listVersions(@Param("id") groupId: string): Promise<VersionDto[]> {
    const versions = await this.prisma.groupVersion.findMany({
      where: { groupId },
      orderBy: { version: "desc" },
      select: { id: true, version: true, source: true, fileName: true, memberCount: true, contentHash: true, summary: true, createdAt: true },
    });
    // 선거를 만들 때 분류로 거르면 몇 명이 되는지 미리 보여 주려고 분류별 인원을 함께 준다
    const counts = await this.prisma.groupMember.groupBy({
      by: ["versionId", "category"], where: { versionId: { in: versions.map((v) => v.id) }, category: { not: null } }, _count: { _all: true },
    });
    return versions.map((v) => ({
      ...v,
      categories: counts.filter((c) => c.versionId === v.id).map((c) => ({ category: c.category!, count: c._count._all })).sort((x, y) => x.category.localeCompare(y.category)),
    }));
  }

  /**
   * 명단 올리기. multipart 의 file(csv/xls/xlsx) 또는 JSON { rows } / { text }.
   * 양식(template)은 standard(학번·이름, 메일과 분류는 있으면) 또는 housing(호실배정표). 보내지 않으면 머리글을 보고 고른다.
   * 틀린 행은 빼고 새 버전을 만들며, 빠진 행은 사유와 함께 돌려준다. ?dryRun=true 면 검증 결과만 돌려주고 저장하지 않는다.
   * 원본 파일은 저장하지 않고 해시만 감사 로그에 남긴다.
   */
  @Post("groups/:id/versions")
  @RequirePerm("electorate.upload", "GROUP", "id")
  @UseInterceptors(FileInterceptor("file", { limits: { fileSize: MAX_FILE_BYTES, files: 1 } }))
  @ApiConsumes("multipart/form-data", "application/json")
  @ApiBody({ type: RosterJsonUpload, description: "JSON 으로 올릴 때의 본문. 파일은 multipart 의 file 필드로 보낸다." })
  @ApiOkResponse({ type: VersionUploadResponse })
  async upload(
    @CurrentUser() user: RequestUser,
    @Param("id") groupId: string,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: { rows?: unknown; text?: unknown; template?: unknown },
    @Query() query: { dryRun?: string; template?: string },
  ): Promise<VersionUploadResponse> {
    const wanted = query.template ?? body?.template;
    if (wanted !== undefined && wanted !== "auto" && !isTemplateId(wanted)) throw badRequest("알 수 없는 양식입니다.", "ROSTER_TEMPLATE_UNKNOWN");
    const want: TemplateId | undefined = isTemplateId(wanted) ? wanted : undefined;

    let rows: RawRow[];
    let early: Rejected[] = [];
    let read: { template: TemplateId; detected: TemplateId | null; rooms: number | null } = { template: "standard", detected: null, rooms: null };
    let fileName: string | null = null;
    let fileHash: string | null = null;
    if (file) {
      // multer 는 파일 이름을 latin1 로 읽는다. 한글 이름을 되살린다.
      fileName = Buffer.from(file.originalname, "latin1").toString("utf8").slice(0, 200);
      fileHash = sha256Hex(file.buffer);
      ({ rows, rejected: early, ...read } = readFile(file.buffer, fileName, want));
    } else if (typeof body?.text === "string") {
      ({ rows, rejected: early, ...read } = readText(body.text, want));
    } else if (Array.isArray(body?.rows)) {
      if (body.rows.length > MAX_ROWS) throw badRequest(`한 번에 ${MAX_ROWS}행까지만 올릴 수 있습니다.`, "ROSTER_TOO_LARGE");
      rows = body.rows.map((r, i) => {
        const o = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
        return { row: i + 1, studentId: o.studentId, name: o.name, email: o.email, category: o.category };
      });
    } else {
      throw badRequest("file, text, rows 중 하나가 필요합니다.");
    }

    const checked = validateRows(rows, this.config.undergradRegex);
    const members = checked.members;
    const rejected = [...early, ...checked.rejected].sort((a, b) => a.row - b.row);
    if (members.length === 0) throw badRequest("받을 수 있는 행이 하나도 없습니다.", "ROSTER_EMPTY");
    const extra = { ...read, categories: categoryCounts(members) };
    const hash = contentHash(members);
    const dry = query.dryRun === "true" || query.dryRun === "1";

    try {
      return await this.prisma.$transaction(async (tx) => {
        const prev = await tx.groupVersion.findFirst({ where: { groupId }, orderBy: { version: "desc" } });
        const prevMembers: Member[] = prev
          ? await tx.groupMember.findMany({ where: { versionId: prev.id }, select: { studentId: true, name: true, email: true, category: true } })
          : [];
        const changes = diffMembers(prevMembers, members);
        const summary = summaryText(changes);
        if (dry) return { version: null, versionId: null, memberCount: members.length, summary, changes, contentHash: hash, rejected, ...extra };

        const v = await tx.groupVersion.create({
          data: {
            groupId, version: (prev?.version ?? 0) + 1, source: file ? "UPLOAD" : "MANUAL",
            fileName, fileHash, memberCount: members.length, contentHash: hash, summary, createdById: user.id,
          },
        });
        await tx.groupMember.createMany({ data: members.map((m) => ({ ...m, versionId: v.id, source: v.source })) });
        await this.audit.append({
          actorId: user.id, action: "roster.version.create", resourceType: "GROUP", resourceId: groupId,
          detail: { versionId: v.id, version: v.version, memberCount: members.length, rejected: rejected.length, contentHash: hash, fileHash, template: read.template, ...changes },
        }, tx);
        return { version: v.version, versionId: v.id, memberCount: members.length, summary, changes, contentHash: hash, rejected, ...extra };
      }, { timeout: 30_000 });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("ROSTER_VERSION_CONFLICT", "다른 사람이 같은 명단을 동시에 올렸습니다. 다시 시도해 주세요.");
      // 올리는 사이에 명단이 삭제되었다
      if (isForeignKeyViolation(e)) throw notFound("명단을 찾을 수 없습니다.");
      throw e;
    }
  }

  @Get("groups/:id/versions/:v/members")
  @RequirePerm("electorate.view", "GROUP", "id")
  @ApiOkResponse({ type: MembersPage })
  async members(
    @CurrentUser() user: RequestUser,
    @Param("id") groupId: string,
    @Param("v") v: string,
    @Query("page") pageQ?: string,
    @Query("pageSize") sizeQ?: string,
    @Query("q") qQ?: string,
  ): Promise<MembersPage> {
    const version = /^\d+$/.test(v) ? await this.prisma.groupVersion.findUnique({ where: { groupId_version: { groupId, version: Number(v) } } }) : null;
    if (!version) throw notFound("명단 버전을 찾을 수 없습니다.");
    const page = Math.max(Number(pageQ) || 1, 1);
    const pageSize = Math.min(Math.max(Number(sizeQ) || 50, 1), 200);
    // 검색어는 학번이나 이름의 일부. 명단 전체에서 찾는다(화면에 불러온 쪽만이 아니라).
    const q = (qQ ?? "").trim().slice(0, 40);
    const where = q
      ? { versionId: version.id, OR: [{ studentId: { contains: q } }, { name: { contains: q, mode: "insensitive" as const } }] }
      : { versionId: version.id };
    const items = await this.prisma.groupMember.findMany({
      where,
      orderBy: { studentId: "asc" },
      skip: (page - 1) * pageSize,
      take: pageSize,
      select: { studentId: true, name: true, email: true, category: true },
    });
    await this.audit.append({
      actorId: user.id, action: "roster.members.view", resourceType: "GROUP", resourceId: groupId,
      detail: { versionId: version.id, page, pageSize, searched: !!q },
    });
    const total = q ? await this.prisma.groupMember.count({ where }) : version.memberCount;
    return { items, total, page, pageSize };
  }
}
