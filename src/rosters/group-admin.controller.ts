import { Body, Controller, Delete, Param, Patch, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiTags } from "@nestjs/swagger";
import type { ElectionStatus } from "@prisma/client";
import { IsNotEmpty, IsString, MaxLength } from "class-validator";
import { AuditService } from "../audit/audit.service.js";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { Clock } from "../common/clock.js";
import { ApiError, conflict, notFound } from "../common/errors.js";
import { isUniqueViolation, PrismaService, type Tx } from "../common/prisma.service.js";
import { effectiveStatus } from "../elections/status.js";
import { groupName } from "./group-name.js";
import { GroupDto } from "./rosters.controller.js";

/**
 * 끝난 선거의 상태. 결과를 공표했거나 개표 없이 끝낸 선거는 선거인 명부(ElectorateEntry)·명부 해시·결과를 스스로 갖고 있어
 * 원본 명단이 없어도 된다. 그 밖의 선거(초안, 확정 뒤 공표 전)가 쓰는 명단은 삭제할 수 없다.
 */
const FINISHED: ReadonlySet<ElectionStatus> = new Set<ElectionStatus>(["PUBLISHED", "CONFIRMED", "CLOSED_UNOPENED", "CANCELLED"]);

export class RenameGroupRequest {
  @ApiProperty({ example: "2026-2 G하우스 거주자", description: "앞뒤 공백을 뺀 1~100자. 같은 단체 안에서 겹칠 수 없다" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  name!: string;
}

export class BlockingElectionDto {
  @ApiProperty() id!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ description: "보여 주는 상태 (DRAFT, FROZEN, OPEN, CLOSED, TALLIED …)" }) status!: string;
  @ApiProperty({ enum: ["DRAFT", "IN_PROGRESS"], description: "DRAFT: 초안이 이 명단을 가리킨다. IN_PROGRESS: 확정했고 아직 결과를 공표하지 않았다" })
  reason!: "DRAFT" | "IN_PROGRESS";
}

export class GroupDeleteResponse {
  @ApiProperty() id!: string;
  @ApiProperty({ description: "dryRun 이면 false (아무것도 지우지 않았다)" }) deleted!: boolean;
  @ApiProperty({ description: "지운 버전 수" }) versions!: number;
  @ApiProperty({ description: "가장 최근 버전의 인원수. 버전이 없으면 0" }) memberCount!: number;
  @ApiProperty({ description: "지운 명단 행 수(모든 버전의 학번·이름·메일·분류)" }) memberRows!: number;
  @ApiProperty({ description: "이 명단으로 치르고 끝난 선거 수. 기록은 그대로 두고 원본 명단을 가리키는 값만 비운다" }) detachedElections!: number;
  @ApiProperty({ description: "회수한, 이 명단에만 걸려 있던 권한 부여 수" }) revokedGrants!: number;
}

const inUseMessage = (blocking: BlockingElectionDto[]): string => {
  const names = blocking.slice(0, 3).map((e) => `「${e.title}」`).join(", ");
  const more = blocking.length > 3 ? ` 외 ${blocking.length - 3}건` : "";
  return `이 명단을 쓰는 선거가 있어 삭제할 수 없습니다: ${names}${more}. 초안은 다른 명단을 쓰도록 바꾸고, 진행 중인 선거는 결과를 공표한 뒤에 다시 시도해 주세요.`;
};

/** 명단 이름 바꾸기와 삭제. 둘 다 그 명단의 group.manage 권한(명부 담당·조직 관리자)이 필요하다. */
@ApiTags("명단")
@ApiBearerAuth()
@Controller()
export class GroupAdminController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly audit: AuditService,
    private readonly clock: Clock,
  ) {}

  /** 명단 행을 잠근다. 이름 바꾸기·삭제·새 버전 올리기가 한 줄로 선다(새 버전은 이 행을 외래 키로 가리키므로 기다린다). */
  private async lockGroup(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "Group" WHERE "id" = ${id} FOR UPDATE`;
    if (rows.length === 0) throw notFound("명단을 찾을 수 없습니다.");
    return tx.group.findUniqueOrThrow({ where: { id } });
  }

  /**
   * 이름 바꾸기. 이름은 명단 행에만 있다: 선거는 명단 버전의 id 로 명단을 가리키고, 확정할 때 만드는 선거인 명부·명부 해시·
   * 선거 정의(ElectionJson)에는 명단 이름이 들어가지 않는다. 그래서 초안에서는 새 이름이 보이고, 확정된 선거의 기록은 달라지지 않는다.
   * 감사 로그에는 명단 이름을 적지 않는다(이름에 사람이나 호실이 들어갈 수 있다).
   */
  @Patch("groups/:id")
  @RequirePerm("group.manage", "GROUP", "id")
  @ApiOkResponse({ type: GroupDto })
  async rename(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: RenameGroupRequest): Promise<GroupDto> {
    const name = groupName(body.name);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const g = await this.lockGroup(tx, id);
        const latest = await tx.groupVersion.findFirst({ where: { groupId: id }, orderBy: { version: "desc" }, select: { version: true } });
        const dto = { id: g.id, orgId: g.orgId, name, latestVersion: latest?.version ?? null };
        if (name === g.name) return dto;
        await tx.group.update({ where: { id }, data: { name } });
        await this.audit.append({ actorId: user.id, action: "group.rename", resourceType: "GROUP", resourceId: id, detail: { orgId: g.orgId } }, tx);
        return dto;
      });
    } catch (e) {
      if (isUniqueViolation(e)) throw conflict("GROUP_EXISTS", "같은 이름의 명단이 이미 있습니다.");
      throw e;
    }
  }

  /**
   * 명단 삭제. 한 트랜잭션에서: 명단과 그 버전들을 잠금 → 이 명단을 쓰는 선거 확인 → 끝난 선거의 groupVersionId 비움 →
   * 명단 행(학번·이름·메일·분류) 전부 삭제 → 버전 삭제 → 이 명단에만 걸린 권한 회수 → 명단 삭제 → 감사 로그.
   *
   * - 초안이나 확정 뒤 공표 전인 선거가 이 명단을 쓰면 409 ROSTER_IN_USE 로 거부하고 그 선거들을 알려 준다.
   * - 끝난 선거는 확정할 때 선거인 명부를 따로 복사해 두었으므로(ElectorateEntry, rosterHash) 기록이 그대로 남는다.
   * - 버전 행을 FOR UPDATE 로 잠그므로, 그 사이에 이 명단을 가리키는 선거를 만들거나 초안을 이 명단으로 바꾸는 요청은
   *   삭제가 끝날 때까지 기다렸다가 외래 키 위반으로 실패한다(404). 먼저 저장된 초안이 있으면 삭제가 거부된다.
   * - ?dryRun=true 면 같은 확인만 하고 지우지 않는다.
   */
  @Delete("groups/:id")
  @RequirePerm("group.manage", "GROUP", "id")
  @ApiOkResponse({ type: GroupDeleteResponse })
  async remove(@CurrentUser() user: RequestUser, @Param("id") id: string, @Query("dryRun") dryRun?: string): Promise<GroupDeleteResponse> {
    const dry = dryRun === "true" || dryRun === "1";
    try {
      return await this.prisma.$transaction(async (tx) => {
        const g = await this.lockGroup(tx, id);
        const versions = await tx.$queryRaw<{ id: string; version: number; memberCount: number }[]>`
          SELECT "id", "version", "memberCount" FROM "GroupVersion" WHERE "groupId" = ${id} ORDER BY "version" DESC FOR UPDATE`;
        const versionIds = versions.map((v) => v.id);
        const elections = await tx.election.findMany({
          where: { groupVersionId: { in: versionIds } },
          orderBy: { createdAt: "asc" },
          select: { id: true, title: true, status: true, opensAt: true, closesAt: true },
        });
        const now = this.clock.now();
        const blocking: BlockingElectionDto[] = elections
          .filter((e) => !FINISHED.has(e.status))
          .map((e) => ({ id: e.id, title: e.title, status: effectiveStatus(e, now), reason: e.status === "DRAFT" ? "DRAFT" : "IN_PROGRESS" }));
        if (blocking.length > 0) throw new ApiError(409, "ROSTER_IN_USE", inUseMessage(blocking), { elections: blocking });

        const finishedIds = elections.map((e) => e.id);
        const memberRows = await tx.groupMember.count({ where: { versionId: { in: versionIds } } });
        const grants = { resourceType: "GROUP" as const, resourceId: id, revokedAt: null };
        const out: GroupDeleteResponse = {
          id, deleted: !dry, versions: versions.length, memberCount: versions[0]?.memberCount ?? 0, memberRows,
          detachedElections: finishedIds.length, revokedGrants: await tx.grant.count({ where: grants }),
        };
        if (dry) return out;

        await tx.election.updateMany({ where: { id: { in: finishedIds } }, data: { groupVersionId: null } });
        await tx.groupMember.deleteMany({ where: { versionId: { in: versionIds } } });
        await tx.groupVersion.deleteMany({ where: { groupId: id } });
        await tx.grant.updateMany({ where: grants, data: { revokedAt: now } });
        await tx.group.delete({ where: { id } });
        await this.audit.append({
          actorId: user.id, action: "group.delete", resourceType: "GROUP", resourceId: id,
          detail: {
            orgId: g.orgId, versions: out.versions, memberRows, versionIds, detachedElectionIds: finishedIds, revokedGrants: out.revokedGrants,
          },
        }, tx);
        return out;
      }, { timeout: 30_000 });
    } catch (e) {
      if (!dry && e instanceof ApiError && e.code === "ROSTER_IN_USE") {
        const electionIds = (e.extra?.elections as BlockingElectionDto[]).map((x) => x.id);
        await this.audit.append({ actorId: user.id, action: "group.delete.denied", resourceType: "GROUP", resourceId: id, detail: { reason: "IN_USE", electionIds } });
      }
      throw e;
    }
  }
}
