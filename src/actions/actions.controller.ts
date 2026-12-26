import { Body, Controller, Get, HttpCode, Param, Post, Query } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiQuery, ApiTags } from "@nestjs/swagger";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { ActionsService } from "./actions.service.js";
import { ElectorateService } from "../elections/electorate.service.js";
import {
  ActionResponse, DecideActionBody, ElectorateChangeBody, ElectorateListResponse, ElectorateResponse, ExcludeBody, ExtendBody, OptionalReasonBody,
  ParticipationExportBody, ParticipationExportResponse, ParticipationResponse, PendingActionDto, ReasonBody, RejectActionBody,
} from "./dto.js";

/**
 * 선거의 상태를 바꾸는 민감한 행위와 다자 승인 (DESIGN 7.4, 8.3, 8.5).
 * 행위마다 응답의 action 이 null 이면 바로 실행된 것이고, 값이 있으면 다른 사람의 승인을 기다리는 중이다.
 */
@ApiTags("선거 진행·다자 승인")
@ApiBearerAuth()
@Controller()
export class ActionsController {
  constructor(private readonly actions: ActionsService, private readonly electorate: ElectorateService) {}

  /** 조기 종료. 규칙에서 허용한 선거이고 투표 중일 때만. */
  @Post("elections/:id/close")
  @HttpCode(200)
  @RequirePerm("election.close", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  close(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: OptionalReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "EARLY_CLOSE", { ...body });
  }

  /** 투표 기간 연장. 연장을 허용한 선거에서 개표 기준에 못 미쳤을 때만. */
  @Post("elections/:id/extend")
  @HttpCode(200)
  @RequirePerm("election.extend", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  extend(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ExtendBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "EXTEND", { ...body });
  }

  /**
   * 확정: 명부를 굳히고 투표함에 등록한다. 승인자 수를 정해 둔 초안이면 승인이 모인 뒤에, 그때의 상태를 다시 확인하고 실행한다.
   * 승인을 기다리는 동안 초안을 고치면 요청은 만료된다.
   */
  @Post("elections/:id/freeze")
  @HttpCode(200)
  @RequirePerm("election.freeze", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  freeze(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: OptionalReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "FREEZE", { ...body });
  }

  /** 강제 개표. 투표가 끝났고 개표 기준에 못 미친 선거의 표를 열기로 정한다. 이유는 결과와 함께 공개된다. */
  @Post("elections/:id/tally/force")
  @HttpCode(200)
  @RequirePerm("election.cancel", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  forceTally(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "FORCE_TALLY", { ...body });
  }

  /** 선거 취소. 투표가 끝나기 전까지. */
  @Post("elections/:id/cancel")
  @HttpCode(200)
  @RequirePerm("election.cancel", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  cancel(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "CANCEL", { ...body });
  }

  /** 미개표 종결. 투표가 끝났고 아직 개표하지 않았을 때. 표는 끝내 열지 않는다. */
  @Post("elections/:id/close-unopened")
  @HttpCode(200)
  @RequirePerm("election.cancel", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  closeUnopened(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "CLOSE_UNOPENED", { ...body });
  }

  /** 무효 처리. 개표한 선거의 결과를 내린다. */
  @Post("elections/:id/invalidate")
  @HttpCode(200)
  @RequirePerm("election.cancel", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  invalidate(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "INVALIDATE", { ...body });
  }

  /** 확정 뒤 선거인 제외 (선거권이 없는 것으로 확인된 사람). 투표가 끝나기 전까지. */
  @Post("elections/:id/electorate/exclude")
  @HttpCode(200)
  @RequirePerm("eligibility.review", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  exclude(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ExcludeBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "ROSTER_CHANGE_AFTER_FREEZE", { ...body });
  }

  /**
   * 참여 현황(누가 투표권을 받았고 누가 아직인지) 열람 요청. 승인이 필요한 선거에서 쓴다.
   * 승인이 끝나면 요청한 사람이 24시간 동안 볼 수 있다. 승인이 필요 없는 선거에서는 요청 없이 바로 볼 수 있다.
   */
  @Post("elections/:id/voter-list")
  @HttpCode(200)
  @RequirePerm("electorate.participation", "ELECTION", "id")
  @ApiOkResponse({ type: ActionResponse })
  voterList(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<ActionResponse> {
    return this.actions.run(user, id, "EXPORT_VOTER_LIST", { ...body });
  }

  /** 참여 현황: 선거인마다 투표권을 받았는지. 표의 내용과는 이어지지 않는다. 볼 때마다 감사 기록이 남는다. */
  @Get("elections/:id/participation")
  @RequirePerm("electorate.participation", "ELECTION", "id")
  @ApiQuery({ name: "filter", required: false, enum: ["all", "pending", "done"] })
  @ApiQuery({ name: "q", required: false, description: "학번이나 이름의 일부" })
  @ApiQuery({ name: "offset", required: false })
  @ApiQuery({ name: "limit", required: false, description: "1–200, 기본 50" })
  @ApiOkResponse({ type: ParticipationResponse })
  participation(
    @CurrentUser() user: RequestUser, @Param("id") id: string,
    @Query("filter") filter?: string, @Query("q") q?: string, @Query("offset") offset?: string, @Query("limit") limit?: string,
  ): Promise<ParticipationResponse> {
    return this.electorate.participation(user, id, { filter, q, offset, limit });
  }

  /** 참여 현황 내보내기: 조건에 맞는 선거인 전부. 내보낼 때마다 감사 기록이 남는다. */
  @Post("elections/:id/participation/export")
  @HttpCode(200)
  @RequirePerm("electorate.participation", "ELECTION", "id")
  @ApiOkResponse({ type: ParticipationExportResponse })
  participationExport(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ParticipationExportBody): Promise<ParticipationExportResponse> {
    return this.electorate.exportParticipation(user, id, body);
  }

  /** 선거인 명부. 선거를 고칠 수 있거나 명부를 볼 수 있는 사람에게만. */
  @Get("elections/:id/electorate")
  @ApiQuery({ name: "q", required: false, description: "학번이나 이름의 일부" })
  @ApiQuery({ name: "offset", required: false })
  @ApiQuery({ name: "limit", required: false, description: "1–200, 기본 50" })
  @ApiOkResponse({ type: ElectorateListResponse })
  electorateList(
    @CurrentUser() user: RequestUser, @Param("id") id: string,
    @Query("q") q?: string, @Query("offset") offset?: string, @Query("limit") limit?: string,
  ): Promise<ElectorateListResponse> {
    return this.electorate.list(user, id, { q, offset, limit });
  }

  /**
   * 투표 시작 전 선거인 명부 수정: 추가, 이름·분류 수정, 삭제, 명단에서 다시 가져오기, 전부 비우기.
   * 초안에서는 바로 실행된다. 확정한 선거에서는 "확정 후 명부 변경"의 승인 규칙을 따른다.
   */
  @Post("elections/:id/electorate")
  @HttpCode(200)
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: ElectorateResponse })
  async electorateChange(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ElectorateChangeBody): Promise<ElectorateResponse> {
    return this.actions.run(user, id, "ROSTER_CHANGE_AFTER_FREEZE", await this.electorate.prepare(user, id, { ...body }));
  }

  /** 이 선거의 승인 요청: 대기 중인 것 전부와 최근에 끝난 것 */
  @Get("elections/:id/actions")
  @ApiOkResponse({ type: [PendingActionDto] })
  list(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<PendingActionDto[]> {
    return this.actions.listFor(user, id);
  }

  /** 내가 승인할 수 있는 모든 선거의 요청과 내가 발의한 요청 */
  @Get("pending-actions")
  @ApiOkResponse({ type: [PendingActionDto] })
  inbox(@CurrentUser() user: RequestUser): Promise<PendingActionDto[]> {
    return this.actions.inbox(user);
  }

  /** 승인. 필요한 수가 차면 바로 실행된다. 발의자는 자기 요청을 승인할 수 없다. */
  @Post("elections/:id/actions/:aid/approve")
  @HttpCode(200)
  @ApiOkResponse({ type: ActionResponse })
  approve(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("aid") aid: string, @Body() body: DecideActionBody): Promise<ActionResponse> {
    return this.actions.decide(user, id, aid, true, body.note ?? "");
  }

  /** 반려. 한 사람이라도 반려하면 요청이 끝난다. */
  @Post("elections/:id/actions/:aid/reject")
  @HttpCode(200)
  @ApiOkResponse({ type: ActionResponse })
  reject(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("aid") aid: string, @Body() body: RejectActionBody): Promise<ActionResponse> {
    return this.actions.decide(user, id, aid, false, body.note);
  }

  /** 발의자가 자기 요청을 거둔다. */
  @Post("elections/:id/actions/:aid/withdraw")
  @HttpCode(200)
  @ApiOkResponse({ type: ActionResponse })
  withdraw(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("aid") aid: string): Promise<ActionResponse> {
    return this.actions.withdraw(user, id, aid);
  }
}
