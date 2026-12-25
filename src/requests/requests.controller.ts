import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { CurrentUser, Public, RequirePerm, type RequestUser } from "../auth/decorators.js";
import { ApproveBody, DecisionResponse, FileRequestBody, MyRequestDto, MyRequestState, RejectBody, RequestSummary, ReviewItemDto } from "./dto.js";
import { RequestsService } from "./requests.service.js";

/** 이의신청(명부에 넣어 달라는 신청)과 수동 승인 (DESIGN 6장) */
@ApiTags("이의신청·수동 승인")
@Controller()
export class RequestsController {
  constructor(private readonly requests: RequestsService) {}

  /** 명부에 없는 사람이 사유를 적어 신청한다. 선거마다 대기 중인 신청은 하나만. */
  @Post("elections/:id/eligibility-requests")
  @ApiBearerAuth()
  @ApiOkResponse({ type: MyRequestDto })
  file(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: FileRequestBody): Promise<MyRequestDto> {
    return this.requests.file(user, id, body);
  }

  /** 내 신청 상태. 선거인이 아니어도 볼 수 있다. */
  @Get("elections/:id/eligibility-requests/me")
  @ApiBearerAuth()
  @ApiOkResponse({ type: MyRequestState })
  mine(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<MyRequestState> {
    return this.requests.mine(user, id);
  }

  /** 수동 승인 건수. 개인 정보 없이 숫자만, 로그인 없이 볼 수 있다. */
  @Public()
  @Get("elections/:id/eligibility-requests/summary")
  @ApiOkResponse({ type: RequestSummary })
  summary(@Param("id") id: string): Promise<RequestSummary> {
    return this.requests.summary(id);
  }

  /** 내가 심사할 수 있는 모든 선거의 신청: 대기 중인 것 전부와 최근에 처리한 것 */
  @Get("eligibility-requests")
  @ApiBearerAuth()
  @ApiOkResponse({ type: [ReviewItemDto] })
  inbox(@CurrentUser() user: RequestUser): Promise<ReviewItemDto[]> {
    return this.requests.inbox(user);
  }

  @Get("elections/:id/eligibility-requests")
  @ApiBearerAuth()
  @RequirePerm("eligibility.review", "ELECTION", "id")
  @ApiOkResponse({ type: [ReviewItemDto] })
  list(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<ReviewItemDto[]> {
    return this.requests.listFor(user, id);
  }

  /** 승인: 신청자를 선거인 명부에 넣는다(출처 APPROVAL). 투표가 끝나기 전까지만. */
  @Post("elections/:id/eligibility-requests/:rid/approve")
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePerm("eligibility.review", "ELECTION", "id")
  @ApiOkResponse({ type: DecisionResponse })
  approve(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("rid") rid: string, @Body() body: ApproveBody): Promise<DecisionResponse> {
    return this.requests.decide(user, id, rid, true, body.note ?? "");
  }

  @Post("elections/:id/eligibility-requests/:rid/reject")
  @HttpCode(200)
  @ApiBearerAuth()
  @RequirePerm("eligibility.review", "ELECTION", "id")
  @ApiOkResponse({ type: DecisionResponse })
  reject(@CurrentUser() user: RequestUser, @Param("id") id: string, @Param("rid") rid: string, @Body() body: RejectBody): Promise<DecisionResponse> {
    return this.requests.decide(user, id, rid, false, body.note);
  }
}
