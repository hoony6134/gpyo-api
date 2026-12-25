import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { CurrentUser, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { ActionsService } from "./actions.service.js";
import {
  ActionResponse, DecideActionBody, ExcludeBody, ExtendBody, OptionalReasonBody, PendingActionDto, ReasonBody, RejectActionBody, VoterListResponse, VoterRowDto,
} from "./dto.js";

/**
 * 선거의 상태를 바꾸는 민감한 행위와 다자 승인 (DESIGN 7.4, 8.3, 8.5).
 * 행위마다 응답의 action 이 null 이면 바로 실행된 것이고, 값이 있으면 다른 사람의 승인을 기다리는 중이다.
 */
@ApiTags("선거 진행·다자 승인")
@ApiBearerAuth()
@Controller()
export class ActionsController {
  constructor(private readonly actions: ActionsService) {}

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

  /** 투표자 명단 추출. 바로 실행되면 rows 가 함께 온다. 승인이 필요하면 승인이 끝난 뒤 GET 으로 받는다. */
  @Post("elections/:id/voter-list")
  @HttpCode(200)
  @RequirePerm("turnout.view_names", "ELECTION", "id")
  @ApiOkResponse({ type: VoterListResponse })
  async voterList(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: ReasonBody): Promise<VoterListResponse> {
    const r = await this.actions.run(user, id, "EXPORT_VOTER_LIST", { ...body });
    return r.action ? r : { ...r, rows: await this.actions.voterRows(id) };
  }

  /** 승인이 끝난 투표자 명단을 요청한 사람이 받아 간다. 24시간 안에 한 번만. */
  @Get("elections/:id/voter-list/:aid")
  @RequirePerm("turnout.view_names", "ELECTION", "id")
  @ApiOkResponse({ type: [VoterRowDto] })
  voterListDownload(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("aid") aid: string): Promise<VoterRowDto[]> {
    return this.actions.downloadVoterList(user, id, aid);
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
