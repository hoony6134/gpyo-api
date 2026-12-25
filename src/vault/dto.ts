import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { ArrayMaxSize, Equals, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from "class-validator";

/** 보관소와 보관분의 형식 이름. 암호화 방식이 바뀌면 숫자를 올린다. */
export const VAULT_FORMAT = "gpyo-key-vault/v1";
export const ESCROW_FORMAT = "gpyo-trustee-escrow/v1";
/** 한 계정이 한 번에 다시 감쌀 수 있는 보관분 수 */
export const MAX_ESCROWS = 200;

const HEX32 = /^[0-9a-f]{64}$/;
const B64U_32 = /^[A-Za-z0-9_-]{43}$/; // 32바이트
const B64U_16 = /^[A-Za-z0-9_-]{22}$/; // 16바이트
const B64U_12 = /^[A-Za-z0-9_-]{16}$/; // 12바이트
// 암호문: 비밀키 32바이트 + GCM 태그 16바이트 = 48바이트(64자)가 v1 이다. 형식이 자랄 여지를 조금 둔다.
const B64U_CT = /^[A-Za-z0-9_-]{64,2048}$/;
// WebAuthn 자격 증명 id 는 1023바이트까지다
const B64U_CRED = /^[A-Za-z0-9_-]{16,1364}$/;

export class PasskeyWrap {
  @ApiProperty({ description: "보관분 형식의 판. 지금은 1" }) @Equals(1) v!: number;
  @ApiProperty({ description: "HKDF 솔트 (base64url 16바이트)" }) @Matches(B64U_16) salt!: string;
  @ApiProperty({ description: "AES-GCM 논스 (base64url 12바이트)" }) @Matches(B64U_12) iv!: string;
  @ApiProperty({ description: "암호문과 태그 (base64url)" }) @Matches(B64U_CT) ct!: string;
}

export class PhraseWrap {
  @ApiProperty() @Equals(1) v!: number;
  @ApiProperty({ description: "일회용 X25519 공개키 (base64url 32바이트)" }) @Matches(B64U_32) epk!: string;
  @ApiProperty() @Matches(B64U_12) iv!: string;
  @ApiProperty() @Matches(B64U_CT) ct!: string;
}

export class VaultExpect {
  @ApiProperty({ description: "내가 본 패스키의 세대. 보관소가 없으면 0" }) @IsInt() @Min(0) @Max(1_000_000) passkeyGen!: number;
  @ApiProperty({ description: "내가 본 복구 문구의 세대. 보관소가 없으면 0" }) @IsInt() @Min(0) @Max(1_000_000) phraseGen!: number;
}

export class PasskeyInput {
  @ApiProperty({ description: "WebAuthn 자격 증명 id (base64url)" }) @Matches(B64U_CRED) credentialId!: string;
  @ApiProperty({ description: "PRF 확장의 입력 (base64url 32바이트)" }) @Matches(B64U_32) prfSalt!: string;
}

export class PhraseInput {
  @ApiProperty({ description: "복구 문구에서 나온 X25519 공개키 (base64url 32바이트)" }) @Matches(B64U_32) publicKey!: string;
}

export class RewrapInput {
  @ApiProperty() @IsString() @MaxLength(64) electionId!: string;
  @ApiProperty({ description: "이 보관분의 공개키 (16진 64자)" }) @Matches(HEX32) h!: string;
  @ApiPropertyOptional({ type: PasskeyWrap }) @IsOptional() @ValidateNested() @Type(() => PasskeyWrap) passkey?: PasskeyWrap;
  @ApiPropertyOptional({ type: PhraseWrap }) @IsOptional() @ValidateNested() @Type(() => PhraseWrap) phrase?: PhraseWrap;
}

export class VaultPutRequest {
  @ApiProperty({ type: VaultExpect }) @ValidateNested() @Type(() => VaultExpect) expect!: VaultExpect;
  @ApiPropertyOptional({ type: PasskeyInput, description: "새 패스키. 처음 등록하거나 바꿀 때" })
  @IsOptional() @ValidateNested() @Type(() => PasskeyInput) passkey?: PasskeyInput;
  @ApiPropertyOptional({ type: PhraseInput, description: "새 복구 문구의 공개키. 처음 만들거나 바꿀 때" })
  @IsOptional() @ValidateNested() @Type(() => PhraseInput) phrase?: PhraseInput;
  @ApiPropertyOptional({ description: "패스키로 만든 복구 문구 공개키의 인증값 (base64url 32바이트). 바꾼 뒤에 패스키가 있으면 꼭 낸다" })
  @IsOptional() @Matches(B64U_32) phraseTag?: string;
  @ApiProperty({ type: [RewrapInput], description: "지금 맡겨 둔 보관분 전부를, 바꾸는 수단으로 다시 감싼 것" })
  @IsArray() @ArrayMaxSize(MAX_ESCROWS) @ValidateNested({ each: true }) @Type(() => RewrapInput) escrows!: RewrapInput[];
}

export class EscrowPutRequest {
  @ApiProperty({ type: VaultExpect }) @ValidateNested() @Type(() => VaultExpect) expect!: VaultExpect;
  @ApiProperty({ description: "감싼 비밀키의 공개키 (16진 64자)" }) @Matches(HEX32) h!: string;
  @ApiPropertyOptional({ type: PasskeyWrap }) @IsOptional() @ValidateNested() @Type(() => PasskeyWrap) passkey?: PasskeyWrap;
  @ApiProperty({ type: PhraseWrap }) @ValidateNested() @Type(() => PhraseWrap) phrase!: PhraseWrap;
}

export class EscrowVerifiedRequest {
  @ApiProperty({ description: "풀어 본 보관분의 공개키" }) @Matches(HEX32) h!: string;
  @ApiProperty({ enum: ["passkey", "phrase"] }) @IsIn(["passkey", "phrase"]) factor!: "passkey" | "phrase";
}

export class VaultPasskeyDto {
  @ApiProperty() credentialId!: string;
  @ApiProperty() prfSalt!: string;
  @ApiProperty() gen!: number;
  @ApiProperty({ type: String, format: "date-time" }) setAt!: Date;
}
export class VaultPhraseDto {
  @ApiProperty() publicKey!: string;
  @ApiProperty({ type: String, nullable: true }) tag!: string | null;
  @ApiProperty() gen!: number;
  @ApiProperty({ type: String, format: "date-time" }) setAt!: Date;
}
export class EscrowSummaryDto {
  @ApiProperty() electionId!: string;
  @ApiProperty() title!: string;
  @ApiProperty() status!: string;
  @ApiProperty() index!: number;
  @ApiProperty() h!: string;
  @ApiProperty({ description: "등록된 공개키의 보관분인지. 아니면 아직 공개키를 내기 전의 것" }) registered!: boolean;
  @ApiProperty() passkey!: boolean;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) passkeyVerifiedAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) phraseVerifiedAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time" }) updatedAt!: Date;
}
export class VaultResponse {
  @ApiProperty() format!: string;
  @ApiProperty({ type: VaultPasskeyDto, nullable: true }) passkey!: VaultPasskeyDto | null;
  @ApiProperty({ type: VaultPhraseDto, nullable: true }) phrase!: VaultPhraseDto | null;
  @ApiProperty({ type: [EscrowSummaryDto] }) escrows!: EscrowSummaryDto[];
}
export class EscrowResponse {
  @ApiProperty() format!: string;
  @ApiProperty() electionId!: string;
  @ApiProperty() index!: number;
  @ApiProperty() h!: string;
  @ApiProperty({ type: PasskeyWrap, nullable: true }) passkey!: PasskeyWrap | null;
  @ApiProperty({ type: PhraseWrap }) phrase!: PhraseWrap;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) passkeyVerifiedAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) phraseVerifiedAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time" }) updatedAt!: Date;
}
