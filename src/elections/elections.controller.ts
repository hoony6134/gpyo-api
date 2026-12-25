import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Put, Res } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import type { Response } from "express";
import { CurrentUser, Public, RequirePerm, type RequestUser } from "../auth/decorators.js";
import {
  ClosingResponse, CreateElectionRequest, ElectionAdminView, ElectionDeleteResponse, ElectionDetail, ElectionListItem, IdResponse, MyOpenBallot, OpenBallotBody, OpenBallotList,
  PatchElectionRequest, ReleaseResponse, ResultResponse, TallyResponse, TieBreakRequest, TokenRequest, TokenResponse, TrusteeKeyRequest, TrusteesRequest,
  TrusteesResponse, TurnoutResponse, KeygenPostRequest, KeygenView, VisibilityRequest, VisibilityResponse,
} from "./dto.js";
import { ElectionsService } from "./elections.service.js";
import { KeygenService } from "./keygen.service.js";
import { TallyService } from "./tally.service.js";
import { VotingService } from "./voting.service.js";

@ApiTags("유권자")
@Controller()
export class VoterController {
  constructor(private readonly elections: ElectionsService, private readonly voting: VotingService, private readonly tallies: TallyService) {}

  @Get("elections")
  @ApiBearerAuth()
  @ApiOkResponse({ type: [ElectionListItem] })
  list(@CurrentUser() user: RequestUser): Promise<ElectionListItem[]> {
    return this.elections.list(user);
  }

  @Get("elections/:id")
  @ApiBearerAuth()
  @ApiOkResponse({ type: ElectionDetail })
  detail(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<ElectionDetail> {
    return this.elections.detail(user, id);
  }

  /** 투표권 발급. 두 번째 요청은 409 TOKEN_ALREADY_ISSUED. */
  @Post("elections/:id/token")
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOkResponse({ type: TokenResponse })
  token(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TokenRequest): Promise<TokenResponse> {
    return this.voting.issueToken(user, id, body.blinded);
  }

  /** 기명투표의 표를 낸다. 재투표를 허용한 선거면 다시 내서 바꿀 수 있다. */
  @Post("elections/:id/open-ballot")
  @HttpCode(200)
  @ApiBearerAuth()
  @ApiOkResponse({ type: MyOpenBallot })
  castOpen(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: OpenBallotBody): Promise<MyOpenBallot> {
    return this.voting.castOpen(user, id, body.choices);
  }

  /** 내가 낸 기명 표 */
  @Get("elections/:id/open-ballot/me")
  @ApiBearerAuth()
  @ApiOkResponse({ type: MyOpenBallot })
  myOpenBallot(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<MyOpenBallot> {
    return this.voting.myOpenBallot(user, id);
  }

  /** 투표율. 선거의 공개 범위와 투표율의 공개 범위가 모두 PUBLIC 이면 로그인 없이 볼 수 있다. */
  @Public()
  @Get("elections/:id/turnout")
  @ApiOkResponse({ type: TurnoutResponse })
  turnout(@CurrentUser() user: RequestUser | undefined, @Param("id") id: string): Promise<TurnoutResponse> {
    return this.voting.turnout(user, id);
  }

  /**
   * 마감 공고: 투표가 끝난 게시판의 기록 수와 마지막 체인 해시. 공개 범위가 PUBLIC 이면 로그인 없이 볼 수 있다.
   * 개표 위원은 복호화하기 전에 화면에 보이는 값이 이 공고, 그리고 다른 위원이 본 값과 같은지 견준다.
   */
  @Public()
  @Get("elections/:id/closing")
  @ApiOkResponse({ type: ClosingResponse })
  closing(@Param("id") id: string): Promise<ClosingResponse> {
    return this.elections.closing(id);
  }

  /** 공표된 결과, 또는 미개표 종결·취소·무효 처리의 공고. 공개 범위가 PUBLIC 이면 로그인 없이 볼 수 있다. */
  @Public()
  @Get("elections/:id/result")
  @ApiOkResponse({ type: ResultResponse })
  result(@Param("id") id: string): Promise<ResultResponse> {
    return this.tallies.result(id);
  }
}

@ApiTags("선거 관리")
@ApiBearerAuth()
@Controller()
export class ElectionAdminController {
  constructor(private readonly elections: ElectionsService, private readonly tallies: TallyService, private readonly keygen: KeygenService) {}

  @Post("orgs/:org/elections")
  @RequirePerm("election.create", "ORGANIZATION", "org")
  @ApiOkResponse({ type: IdResponse })
  create(@CurrentUser() user: RequestUser, @Param("org") org: string, @Body() body: CreateElectionRequest): Promise<IdResponse> {
    return this.elections.create(user, org, body);
  }

  /**
   * 단체 없이 만들기. 로그인한 사람이면 누구나 되고(단체 만들기와 같다), 명부 없는 선거(electorateMode OPEN)만 받는다: 아니면 400 PERSONAL_OPEN_ONLY.
   * 만든 사람의 개인 공간에 담긴다. 개인 공간은 처음 만들 때 생기고 단체 수 한도에 들어가지 않는다.
   */
  @Post("me/elections")
  @ApiOkResponse({ type: IdResponse })
  createPersonal(@CurrentUser() user: RequestUser, @Body() body: CreateElectionRequest): Promise<IdResponse> {
    return this.elections.createPersonal(user, body);
  }

  @Patch("elections/:id")
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  patch(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: PatchElectionRequest): Promise<IdResponse> {
    return this.elections.patch(user, id, body);
  }

  /**
   * 공개 범위 변경. 초안이 아니어도 된다. 결과를 공표했거나 끝난 선거는 넓히는 것만 되고, 좁히려 하면 409 VISIBILITY_NARROW_AFTER_END.
   * 바꿀 때마다 감사 기록(election.visibility)에 앞뒤 값이 남는다.
   */
  @Put("elections/:id/visibility")
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: VisibilityResponse })
  visibility(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: VisibilityRequest): Promise<VisibilityResponse> {
    return this.elections.setVisibility(user, id, body.visibility);
  }

  /**
   * 초안 파기. 확정하기 전에만 되고(그 뒤에는 409 ELECTION_NOT_DRAFT), 위원이 공개키를 냈는지와 상관없다.
   * 문항, 위원과 낸 공개키, 미리 떠 둔 명부, 승인 요청을 함께 지우고 이 선거에만 건 권한을 회수한다.
   */
  @Delete("elections/:id")
  @RequirePerm("election.cancel", "ELECTION", "id")
  @ApiOkResponse({ type: ElectionDeleteResponse })
  remove(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<ElectionDeleteResponse> {
    return this.elections.remove(user, id);
  }

  /**
   * 개표 위원 지정. 순서가 위원 번호다. 같은 사람이 같은 번호로 남으면 낸 공개키를 그대로 두고,
   * 빠진 사람의 키는 지운다. 번호가 바뀐 사람은 키를 다시 내야 하고, 그 사람들이 resubmit 에 담겨 온다.
   */
  @Put("elections/:id/trustees")
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: TrusteesResponse })
  trustees(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TrusteesRequest): Promise<TrusteesResponse> {
    return this.elections.setTrustees(user, id, body.userIds);
  }

  /** 개표 위원 본인만. 권한 부여가 아니라 위원 지정 여부로 판정한다. */
  @Post("elections/:id/trustees/me/key")
  @HttpCode(200)
  @ApiOkResponse({ type: IdResponse })
  trusteeKey(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TrusteeKeyRequest): Promise<IdResponse> {
    return this.elections.submitTrusteeKey(user, id, body);
  }

  /** 문턱 방식의 키 절차: 지금까지의 기록과 진행 상태. 이 선거의 개표 위원과 선거를 관리하는 사람이 본다. */
  @Get("elections/:id/keygen")
  @ApiOkResponse({ type: KeygenView })
  keygenGet(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<KeygenView> {
    return this.keygen.get(user, id);
  }

  /**
   * 개표 위원 본인이 키 절차의 기록 하나를 올린다(통신 키, 분배, 확인, 불만). 초안에서만.
   * 자리는 한 번만 쓸 수 있다: 같은 기록을 다시 올리면 그대로 받고, 다른 기록이면 409 KEYGEN_SLOT_TAKEN. 틀린 기록은 400 KEYGEN_REJECTED.
   */
  @Post("elections/:id/keygen")
  @HttpCode(200)
  @ApiOkResponse({ type: KeygenView })
  keygenPost(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: KeygenPostRequest): Promise<KeygenView> {
    return this.keygen.post(user, id, body);
  }

  /** 키 절차를 새 이름으로 처음부터 다시 시작한다. 앞선 기록은 버린다. 불만이 올라와 무효가 됐거나 위원이 끝까지 오지 않을 때 쓴다. 초안에서만. */
  @Post("elections/:id/keygen/restart")
  @HttpCode(200)
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: KeygenView })
  keygenRestart(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<KeygenView> {
    return this.keygen.restartByAdmin(user, id);
  }

  @Post("elections/:id/freeze")
  @HttpCode(200)
  @RequirePerm("election.freeze", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  freeze(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.elections.freeze(user, id);
  }

  @Get("elections/:id/admin")
  @RequirePerm("turnout.view_aggregate", "ELECTION", "id")
  @ApiOkResponse({ type: ElectionAdminView })
  admin(@Param("id") id: string): Promise<ElectionAdminView> {
    return this.elections.admin(id);
  }

  /**
   * 개표. 게시판 전체를 검증한 뒤 결과를 저장한다(200, status TALLIED).
   * 표가 많아 한 번에 끝나지 않으면 202 와 `verifying: { verified, total }` 을 주고, 다시 부르면 이어서 한다.
   */
  @Post("elections/:id/tally")
  @HttpCode(200)
  @RequirePerm("tally.run", "ELECTION", "id")
  @ApiOkResponse({ type: TallyResponse })
  async tally(@CurrentUser() user: RequestUser, @Param("id") id: string, @Res({ passthrough: true }) res: Response): Promise<TallyResponse> {
    const r = await this.tallies.tally(user, id);
    if (r.verifying) res.status(202);
    return r;
  }

  /** 개표한 결과를 공표 전에 본다. */
  @Get("elections/:id/tally")
  @RequirePerm("tally.run", "ELECTION", "id")
  @ApiOkResponse({ type: ResultResponse })
  tallied(@Param("id") id: string): Promise<ResultResponse> {
    return this.tallies.preview(id);
  }

  /** 순위 선택 문항의 최저 득표 동률을 선거관리 기구의 결정(탈락 순서)으로 푼다. 공표 전에만. */
  @Post("elections/:id/tally/tie-break")
  @HttpCode(200)
  @RequirePerm("tally.run", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  tieBreak(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TieBreakRequest) {
    return this.tallies.tieBreak(user, id, body.contest, body.order);
  }

  /** 개표 기준 확인. 충족했으면 투표함이 복호화 제출을 받기 시작한다. 개표 권한자나 이 선거의 개표 위원이 부른다. */
  @Post("elections/:id/tally/release")
  @HttpCode(200)
  @ApiOkResponse({ type: ReleaseResponse })
  release(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<ReleaseResponse> {
    return this.tallies.release(user, id);
  }

  /** 기명투표에서 누가 무엇을 골랐는지. 개표한 뒤에만. 볼 때마다 감사 로그에 남는다. */
  @Get("elections/:id/open-ballots")
  @RequirePerm("result.view_ballots", "ELECTION", "id")
  @ApiOkResponse({ type: OpenBallotList })
  openBallots(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<OpenBallotList> {
    return this.tallies.openBallots(user, id);
  }

  @Post("elections/:id/publish")
  @HttpCode(200)
  @RequirePerm("result.publish", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  publish(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.tallies.publish(user, id);
  }
}
