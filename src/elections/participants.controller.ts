import { Body, Controller, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";
import { ActionsService } from "../actions/actions.service.js";
import { ActionResponse } from "../actions/dto.js";
import { CurrentUser, Public, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { MARK_MAX, ParticipantsService } from "./participants.service.js";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class MarkParticipantsBody {
  @ApiProperty({ type: [String], description: `참여 기록의 id. 한 번에 ${MARK_MAX}개까지` })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MARK_MAX) @IsString({ each: true })
  entryIds!: string[];

  @ApiProperty({ description: "true 면 무효로 표시, false 면 되돌린다" })
  @IsBoolean()
  invalid!: boolean;

  @ApiPropertyOptional({ description: "사유. 무효로 표시할 때는 꼭 적는다 (1–500자)", maxLength: 500 })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(500)
  reason?: string;

  @ApiPropertyOptional({ description: "명단과 대조해서 고른 것이면 그 명단 버전의 id (감사 기록에 남는다)" })
  @IsOptional() @IsString() @MaxLength(64)
  groupVersionId?: string;
}

export class CompareParticipantsBody {
  @ApiProperty({ description: "대조할 명단 버전의 id" })
  @IsString() @IsNotEmpty() @MaxLength(64)
  groupVersionId!: string;

  @ApiPropertyOptional({ type: String, nullable: true, description: "명단의 분류 열이 이 값인 사람만 대조한다" })
  @IsOptional() @IsString() @MaxLength(100)
  categoryFilter?: string | null;
}

/**
 * 명부 없는 선거(로그인한 모든 사용자)의 참여자 보기와 무효 표시.
 * 무효 표시는 유효 참여 수에서만 빼고 표는 빼지 않는다. 누가 무엇을 골랐는지는 어디에도 없다.
 */
@ApiTags("참여자 (명부 없는 선거)")
@Controller()
export class ParticipantsController {
  constructor(private readonly participants: ParticipantsService, private readonly actions: ActionsService) {}

  /** 공개하는 숫자: 참여, 무효 처리, 유효 참여, 전체 학생 수, 개표 기준, 문항별 영향. 이름은 없다. */
  @Public()
  @Get("elections/:id/participants/summary")
  @ApiOkResponse({ type: Object })
  summary(@CurrentUser() user: RequestUser | undefined, @Param("id") id: string) {
    return this.participants.summary(user, id);
  }

  /** 참여자 목록. 볼 때마다 감사 기록이 남는다. */
  @Get("elections/:id/participants")
  @ApiBearerAuth()
  @RequirePerm("electorate.participation", "ELECTION", "id")
  @ApiQuery({ name: "filter", required: false, enum: ["all", "valid", "invalid"] })
  @ApiQuery({ name: "q", required: false, description: "학번이나 이름의 일부" })
  @ApiQuery({ name: "offset", required: false })
  @ApiQuery({ name: "limit", required: false, description: "1–200, 기본 50" })
  @ApiOkResponse({ type: Object })
  list(
    @CurrentUser() user: RequestUser, @Param("id") id: string,
    @Query("filter") filter?: string, @Query("q") q?: string, @Query("offset") offset?: string, @Query("limit") limit?: string,
  ) {
    return this.participants.list(user, id, { filter, q, offset, limit });
  }

  /** 명단과 대조해 그 명단에 없는 참여자를 무효 후보로 돌려준다. 아무것도 바꾸지 않는다. */
  @Post("elections/:id/participants/compare")
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePerm("electorate.participation", "ELECTION", "id")
  @ApiOkResponse({ type: Object })
  compare(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: CompareParticipantsBody) {
    return this.participants.compare(user, id, body);
  }

  /**
   * 참여자를 무효로 표시하거나 되돌린다. 마감한 뒤부터 결과를 공표하기 전까지.
   * "확정 후 명부 변경"의 승인 규칙을 따른다: 승인자 수가 2 이상이면 요청으로 남는다.
   */
  @Post("elections/:id/participants/mark")
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePerm("eligibility.review", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  mark(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: MarkParticipantsBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "ROSTER_CHANGE_AFTER_FREEZE", {
      mark: body.invalid ? "INVALID" : "VALID", entryIds: body.entryIds, reason: body.reason, groupVersionId: body.groupVersionId,
    });
  }
}
