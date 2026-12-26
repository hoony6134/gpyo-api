import { Body, Controller, Get, HttpCode, Param, Post } from "@nestjs/common";
import { ApiBearerAuth, ApiOkResponse, ApiProperty, ApiPropertyOptional, ApiTags } from "@nestjs/swagger";
import { IsEmail, IsNotEmpty, IsString, MaxLength } from "class-validator";
import { RbacService } from "../rbac/rbac.service.js";
import { AuthService } from "./auth.service.js";
import { CurrentUser, Public, type RequestUser } from "./decorators.js";

export class SessionRequest {
  @ApiProperty({ description: "인포팀 계정이 발급한 OIDC ID 토큰" })
  @IsString() @IsNotEmpty() @MaxLength(8192)
  idToken!: string;
}

export class DevLoginRequest {
  @ApiProperty({ example: "20255001" })
  @IsString() @IsNotEmpty() @MaxLength(32)
  studentId!: string;

  @ApiProperty({ example: "김지스트" })
  @IsString() @IsNotEmpty() @MaxLength(100)
  name!: string;

  @ApiProperty({ example: "gist@gm.gist.ac.kr" })
  @IsEmail() @MaxLength(200)
  email!: string;
}

export class UserDto {
  @ApiProperty() id!: string;
  @ApiProperty() name!: string;
  @ApiProperty() email!: string;
  @ApiProperty({ type: String, nullable: true }) studentId!: string | null;
}

export class SessionResponse {
  @ApiProperty({ description: "세션 JWT. Authorization: Bearer 로 보낸다" }) token!: string;
  @ApiProperty({ type: UserDto }) user!: UserDto;
}

export class GrantDto {
  @ApiProperty() id!: string;
  @ApiProperty() userId!: string;
  @ApiProperty({ type: String, nullable: true }) role!: string | null;
  @ApiProperty({ type: String, nullable: true }) permission!: string | null;
  @ApiProperty({ enum: ["SYSTEM", "ORGANIZATION", "ELECTION_EVENT", "ELECTION", "GROUP"] }) resourceType!: string;
  @ApiProperty({ type: String, nullable: true }) resourceId!: string | null;
  @ApiPropertyOptional({ type: String, nullable: true }) note?: string | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) expiresAt!: Date | null;
}

export class MeResponse {
  @ApiProperty({ type: UserDto }) user!: UserDto;
  @ApiProperty({ type: [GrantDto], description: "개인 공간에 걸린 권한은 단체의 권한이 아니라서 나오지 않는다" }) grants!: GrantDto[];
  @ApiProperty({ description: "단체 없이 투표를 만든 적이 있는지(개인 공간이 있는지)" }) personalSpace!: boolean;
}

export const grantDto = (g: {
  id: string; userId: string; role: string | null; permission: string | null;
  resourceType: string; resourceId: string | null; note: string | null; expiresAt: Date | null;
}): GrantDto => ({
  id: g.id, userId: g.userId, role: g.role, permission: g.permission,
  resourceType: g.resourceType, resourceId: g.resourceId, note: g.note, expiresAt: g.expiresAt,
});

@ApiTags("인증")
@Controller()
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly rbac: RbacService) {}

  @Public()
  @Post("auth/session")
  @HttpCode(200)
  @ApiOkResponse({ type: SessionResponse })
  async session(@Body() body: SessionRequest): Promise<SessionResponse> {
    return this.auth.login(await this.auth.verifyIdToken(body.idToken));
  }

  /** AUTH_MODE=dev 일 때만. 운영에서는 404. */
  @Public()
  @Post("auth/dev-login")
  @HttpCode(200)
  @ApiOkResponse({ type: SessionResponse })
  devLogin(@Body() body: DevLoginRequest): Promise<SessionResponse> {
    return this.auth.devLogin(body);
  }

  /**
   * 계정에 묶인 학번을 푼다. 학번이 정정됐거나 인포팀 계정을 새로 만든 사람이 다시 로그인할 수 있게 하는 길이다.
   * SYSTEM 범위의 grant.manage(시스템 관리자)만 할 수 있고 감사 로그에 남는다.
   */
  @Post("users/:id/student-id/reset")
  @HttpCode(204)
  @ApiBearerAuth()
  async resetStudentId(@CurrentUser() user: RequestUser, @Param("id") id: string): Promise<void> {
    await this.rbac.require(user.id, "grant.manage", { type: "SYSTEM", id: null });
    await this.auth.resetStudentId(user.id, id);
  }

  @Get("me")
  @ApiBearerAuth()
  @ApiOkResponse({ type: MeResponse })
  async me(@CurrentUser() user: RequestUser): Promise<MeResponse> {
    const [all, space] = await Promise.all([this.rbac.activeGrants(user.id), this.rbac.personalOrgOf(user.id)]);
    const grants = all.filter((g) => !(space && g.resourceType === "ORGANIZATION" && g.resourceId === space.id));
    return { user: { id: user.id, name: user.name, email: user.email, studentId: user.studentId }, grants: grants.map(grantDto), personalSpace: !!space };
  }
}
