import { Body, Controller, Get, HttpCode, Param, Patch, Post, Put } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiTags } from "@nestjs/swagger";
import { CurrentUser, Public, RequirePerm, type RequestUser } from "../auth/decorators.js";
import {
  CreateElectionRequest, ElectionAdminView, ElectionDetail, ElectionListItem, IdResponse, PatchElectionRequest, ResultResponse,
  TokenRequest, TokenResponse, TrusteeKeyRequest, TrusteesRequest, TurnoutResponse,
} from "./dto.js";
import { ElectionsService } from "./elections.service.js";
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

  /** 투표율. 공개 범위가 PUBLIC 이면 로그인 없이 볼 수 있다. */
  @Public()
  @Get("elections/:id/turnout")
  @ApiOkResponse({ type: TurnoutResponse })
  turnout(@CurrentUser() user: RequestUser | undefined, @Param("id") id: string): Promise<TurnoutResponse> {
    return this.voting.turnout(user, id);
  }

  /** 공표된 결과. 로그인 없이 볼 수 있다. */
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
  constructor(private readonly elections: ElectionsService, private readonly tallies: TallyService) {}

  @Post("orgs/:org/elections")
  @RequirePerm("election.create", "ORGANIZATION", "org")
  @ApiOkResponse({ type: IdResponse })
  create(@CurrentUser() user: RequestUser, @Param("org") org: string, @Body() body: CreateElectionRequest): Promise<IdResponse> {
    return this.elections.create(user, org, body);
  }

  @Patch("elections/:id")
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  patch(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: PatchElectionRequest): Promise<IdResponse> {
    return this.elections.patch(user, id, body);
  }

  @Put("elections/:id/trustees")
  @RequirePerm("election.edit", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  trustees(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TrusteesRequest): Promise<IdResponse> {
    return this.elections.setTrustees(user, id, body.userIds);
  }

  /** 개표 위원 본인만. 권한 부여가 아니라 위원 지정 여부로 판정한다. */
  @Post("elections/:id/trustees/me/key")
  @HttpCode(200)
  @ApiOkResponse({ type: IdResponse })
  trusteeKey(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: TrusteeKeyRequest): Promise<IdResponse> {
    return this.elections.submitTrusteeKey(user, id, body);
  }

  @Post("elections/:id/freeze")
  @HttpCode(200)
  @RequirePerm("election.freeze", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  freeze(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.elections.freeze(user, id);
  }

  @Post("elections/:id/close")
  @HttpCode(200)
  @RequirePerm("election.close", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  close(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.elections.close(user, id);
  }

  @Get("elections/:id/admin")
  @RequirePerm("turnout.view_aggregate", "ELECTION", "id")
  @ApiOkResponse({ type: ElectionAdminView })
  admin(@Param("id") id: string): Promise<ElectionAdminView> {
    return this.elections.admin(id);
  }

  @Post("elections/:id/tally")
  @HttpCode(200)
  @RequirePerm("tally.run", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  tally(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.tallies.tally(user, id);
  }

  @Post("elections/:id/publish")
  @HttpCode(200)
  @RequirePerm("result.publish", "ELECTION", "id")
  @ApiOkResponse({ type: IdResponse })
  publish(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<IdResponse> {
    return this.tallies.publish(user, id);
  }
}
