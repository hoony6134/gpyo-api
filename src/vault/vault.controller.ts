import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Delete } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiQuery, ApiTags } from "@nestjs/swagger";
import { CurrentUser, type RequestUser } from "../auth/decorators.js";
import { badRequest } from "../common/errors.js";
import { EscrowPutRequest, EscrowResponse, EscrowVerifiedRequest, VaultPutRequest, VaultResponse } from "./dto.js";
import { VaultService } from "./vault.service.js";

/**
 * 개표 위원의 키 보관소. 권한 부여를 보지 않는다: 보관소는 로그인한 본인의 것만, 보관분은 그 선거의 위원 본인만 다룬다.
 * 관리자도 남의 것을 읽지 못한다. 다른 어떤 응답에도 암호문은 들어가지 않는다.
 */
@ApiTags("개표 위원 키 보관")
@ApiBearerAuth()
@Controller()
export class VaultController {
  constructor(private readonly vault: VaultService) {}

  @Get("me/key-vault")
  @ApiOkResponse({ type: VaultResponse })
  get(@CurrentUser() user: RequestUser): Promise<VaultResponse> {
    return this.vault.get(user);
  }

  @Put("me/key-vault")
  @ApiOkResponse({ type: VaultResponse })
  put(@CurrentUser() user: RequestUser, @Body() body: VaultPutRequest): Promise<VaultResponse> {
    return this.vault.put(user, body);
  }

  @Delete("me/key-vault")
  @ApiOkResponse({ type: VaultResponse })
  reset(@CurrentUser() user: RequestUser): Promise<VaultResponse> {
    return this.vault.reset(user);
  }

  @Get("me/key-vault/escrows")
  @ApiOkResponse({ type: [EscrowResponse] })
  escrows(@CurrentUser() user: RequestUser): Promise<EscrowResponse[]> {
    return this.vault.allEscrows(user);
  }

  @Put("elections/:id/trustees/me/escrow")
  @ApiOkResponse({ type: EscrowResponse })
  putEscrow(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: EscrowPutRequest): Promise<EscrowResponse> {
    return this.vault.putEscrow(user, id, body);
  }

  @Get("elections/:id/trustees/me/escrow")
  @ApiQuery({ name: "h", required: false, description: "공개키(16진 64자). 주지 않으면 등록된 공개키의 보관분" })
  @ApiOkResponse({ type: EscrowResponse })
  getEscrow(@CurrentUser() user: RequestUser, @Param("id") id: string, @Query("h") h?: string): Promise<EscrowResponse> {
    if (h !== undefined && !/^[0-9a-f]{64}$/.test(h)) throw badRequest("요청 값이 올바르지 않습니다.", "VALIDATION_FAILED");
    return this.vault.getEscrow(user, id, h);
  }

  @Post("elections/:id/trustees/me/escrow/verified")
  @HttpCode(200)
  @ApiOkResponse({ type: EscrowResponse })
  verified(@CurrentUser() user: RequestUser, @Param("id") id: string, @Body() body: EscrowVerifiedRequest): Promise<EscrowResponse> {
    return this.vault.verified(user, id, body);
  }
}
