import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { BallotType, ElectionVisibility, KeyMode, TurnoutVisibility } from "@prisma/client";
import { Type } from "class-transformer";
import {
  ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsBoolean, IsEnum, IsIn, IsInt, IsISO8601, IsNotEmpty, IsObject, IsOptional, IsString,
  Matches, Max, MaxLength, Min, ValidateNested,
} from "class-validator";

import { MATERIAL_KINDS, type MaterialKind } from "./materials.js";
import { ELECTORATE_MODES, ELECTORATE_NOTE_MAX, ELECTORATE_TOTAL_MAX } from "./open-electorate.js";
import { DENOMINATORS, TIE_BREAKS } from "./ranked.js";

export const CONTEST_TYPES = ["SINGLE", "YES_NO", "RANKED"] as const;

export class OptionInput {
  @ApiProperty({ example: "기호 1 김지스트" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  label!: string;

  @ApiPropertyOptional({ description: "기호" })
  @IsOptional() @IsInt() @Min(0)
  number?: number;

  @ApiPropertyOptional({
    type: Object,
    description:
      "소속 등 덧붙이는 정보. `materials: [{ kind: \"POLICY\" | \"POSTER\" | \"OTHER\", title, url }]` 로 참고 자료 링크를 붙인다"
      + "(선택지마다 10개까지, 제목 1–80자, 주소는 https 만 2000자까지). 어기면 400 INVALID_MATERIAL.",
  })
  @IsOptional() @IsObject()
  detail?: Record<string, unknown>;
}

export class RankedInput {
  @ApiPropertyOptional({ enum: [2], description: "적을 수 있는 순위 수. 2 만 받는다 (기본 2)" })
  @IsOptional() @IsIn([2])
  depth?: number;

  @ApiPropertyOptional({ description: "아무 순위도 적지 않는 표(기권)를 받을지. 기본 false" })
  @IsOptional() @IsBoolean()
  allowBlank?: boolean;

  @ApiPropertyOptional({
    enum: DENOMINATORS,
    description: "과반의 분모. continuing(기본): 유효 투표에서 그 단계까지 기권 처리된 표를 뺀다, valid: 유효 투표 전체, counted: 기권표까지 포함한 전체",
  })
  @IsOptional() @IsIn(DENOMINATORS)
  denominator?: (typeof DENOMINATORS)[number];

  @ApiPropertyOptional({
    enum: TIE_BREAKS,
    description: "최저 득표가 같을 때. stop(기본): 멈추고 선거관리 기구가 정한다, lookback: 앞 단계에서 덜 얻은 후보가 탈락한다",
  })
  @IsOptional() @IsIn(TIE_BREAKS)
  tieBreak?: (typeof TIE_BREAKS)[number];
}

export class ContestInput {
  @ApiProperty({ example: "제16대 G하우스장 선거" })
  @IsString() @IsNotEmpty() @MaxLength(200)
  title!: string;

  @ApiProperty({ enum: CONTEST_TYPES, description: "SINGLE: 하나 고르기, YES_NO: 찬반, RANKED: 순위 선택(후보 3명 이상, 1·2순위)" })
  @IsIn(CONTEST_TYPES)
  type!: (typeof CONTEST_TYPES)[number];

  @ApiPropertyOptional({ type: [OptionInput], description: "기권을 두려면 선택지로 넣는다. YES_NO 에서 생략하면 찬성/반대" })
  @IsOptional() @IsArray() @ArrayMinSize(2) @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => OptionInput)
  options?: OptionInput[];

  @ApiPropertyOptional({ type: Object, description: "당선·가결 기준. 예: { kind: \"PLURALITY\" }" })
  @IsOptional() @IsObject()
  winRule?: Record<string, unknown>;

  @ApiPropertyOptional({ type: RankedInput, description: "RANKED 문항의 설정. 다른 유형에 보내면 400 INVALID_CONTEST" })
  @IsOptional() @ValidateNested() @Type(() => RankedInput)
  ranked?: RankedInput;
}

export class CreateElectionRequest {
  @ApiProperty() @IsString() @IsNotEmpty() @MaxLength(200)
  title!: string;

  @ApiProperty({ format: "date-time" }) @IsISO8601({ strict: true })
  opensAt!: string;

  @ApiProperty({ format: "date-time" }) @IsISO8601({ strict: true })
  closesAt!: string;

  @ApiProperty({ type: [ContestInput] })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ContestInput)
  contests!: ContestInput[];

  @ApiProperty({
    type: Object,
    description: "켜고 끄는 조건. 서버가 해석하는 키: revote(boolean), quorum({ enabled, turnoutPct, strict }), allowEarlyClose(boolean). 나머지는 그대로 보관·공개한다.",
  })
  @IsObject()
  rules!: Record<string, unknown>;

  @ApiPropertyOptional({ description: "선거인 명부로 쓸 명단 버전의 id. 명부 방식(ROSTER)이면 꼭 있어야 한다" })
  @IsOptional() @IsString() @IsNotEmpty()
  groupVersionId?: string;

  @ApiPropertyOptional({ enum: ELECTORATE_MODES, description: "ROSTER(기본): 선거인 명부에 있는 사람, OPEN: 로그인한 모든 사용자(명부 없음)" })
  @IsOptional() @IsIn(ELECTORATE_MODES)
  electorateMode?: (typeof ELECTORATE_MODES)[number];

  @ApiPropertyOptional({ description: "전체 학생 수. 명부 없는 선거의 분모이고 확정할 때 굳는다", minimum: 1 })
  @IsOptional() @IsInt() @Min(1) @Max(ELECTORATE_TOTAL_MAX)
  electorateTotal?: number;

  @ApiPropertyOptional({ description: "전체 학생 수의 출처. 공고에 그대로 나간다", maxLength: ELECTORATE_NOTE_MAX })
  @IsOptional() @IsString() @MaxLength(ELECTORATE_NOTE_MAX)
  electorateNote?: string;

  @ApiPropertyOptional({ example: "G", description: "명단의 분류 열이 이 값인 사람만 선거인으로 삼는다" })
  @IsOptional() @IsString() @MaxLength(100)
  categoryFilter?: string;

  @ApiProperty({ enum: TurnoutVisibility }) @IsEnum(TurnoutVisibility)
  turnoutVisibility!: TurnoutVisibility;

  @ApiPropertyOptional({ enum: ElectionVisibility, default: "PUBLIC", description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" })
  @IsOptional() @IsEnum(ElectionVisibility)
  visibility?: ElectionVisibility;

  @ApiProperty({ description: "투표율 갱신 주기(분). 0 = 실시간, -1 = 마감 후에만" })
  @IsInt() @Min(-1) @Max(1440)
  turnoutRefreshMin!: number;

  @ApiProperty({ enum: BallotType, description: "SECRET: 비밀투표(투표함·암호화), OPEN: 기명투표(누가 무엇을 골랐는지 기록)" }) @IsEnum(BallotType)
  ballotType!: BallotType;

  @ApiPropertyOptional({
    enum: KeyMode,
    description: "개표 위원 키의 방식(비밀투표만). ALL(기본): 위원 전원이 있어야 개표한다. THRESHOLD(실험 기능): 위원 가운데 keyThreshold 명이 모이면 개표한다. 기명투표에 THRESHOLD 를 보내면 400 KEY_MODE_NOT_APPLICABLE",
  })
  @IsOptional() @IsEnum(KeyMode)
  keyMode?: KeyMode;

  @ApiPropertyOptional({ description: "THRESHOLD 에서 개표에 필요한 위원 수 t. 2 이상이어야 한다(1 이면 400 INVALID_THRESHOLD). 위원 수를 넘으면 키 절차를 시작하지 못하고 확정할 수 없다" })
  @IsOptional() @IsInt() @Min(1) @Max(32)
  keyThreshold?: number;

  @ApiPropertyOptional({
    type: Object,
    description: "행위별 승인자 수(1 = 단독 처리, 최대 5). 키: MANUAL_APPROVAL, ROSTER_CHANGE_AFTER_FREEZE, EXTEND, EARLY_CLOSE, CANCEL, CLOSE_UNOPENED, INVALIDATE, EXPORT_VOTER_LIST, FREEZE, FORCE_TALLY(없으면 CLOSE_UNOPENED 의 수). countProposer: 발의자를 승인자 수에 넣을지(기본 false)",
  })
  @IsOptional() @IsObject()
  approvalRules?: Record<string, unknown>;
}

export class PatchElectionRequest {
  @ApiPropertyOptional() @IsOptional() @IsString() @IsNotEmpty() @MaxLength(200)
  title?: string;

  @ApiPropertyOptional({ format: "date-time" }) @IsOptional() @IsISO8601({ strict: true })
  opensAt?: string;

  @ApiPropertyOptional({ format: "date-time" }) @IsOptional() @IsISO8601({ strict: true })
  closesAt?: string;

  @ApiPropertyOptional({ type: [ContestInput], description: "주면 문항 전체를 바꾼다" })
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @ValidateNested({ each: true }) @Type(() => ContestInput)
  contests?: ContestInput[];

  @ApiPropertyOptional({ type: Object }) @IsOptional() @IsObject()
  rules?: Record<string, unknown>;

  @ApiPropertyOptional() @IsOptional() @IsString() @IsNotEmpty()
  groupVersionId?: string;

  @ApiPropertyOptional({ enum: ELECTORATE_MODES, description: "OPEN 으로 바꾸면 지정한 명단과 미리 떠 둔 명부를 버린다" })
  @IsOptional() @IsIn(ELECTORATE_MODES)
  electorateMode?: (typeof ELECTORATE_MODES)[number];

  @ApiPropertyOptional({ type: Number, nullable: true, minimum: 1 })
  @IsOptional() @IsInt() @Min(1) @Max(ELECTORATE_TOTAL_MAX)
  electorateTotal?: number | null;

  @ApiPropertyOptional({ type: String, nullable: true, maxLength: ELECTORATE_NOTE_MAX })
  @IsOptional() @IsString() @MaxLength(ELECTORATE_NOTE_MAX)
  electorateNote?: string | null;

  @ApiPropertyOptional({ type: String, nullable: true, description: "null 이면 필터를 지운다" })
  @IsOptional() @IsString() @MaxLength(100)
  categoryFilter?: string | null;

  @ApiPropertyOptional({ enum: TurnoutVisibility }) @IsOptional() @IsEnum(TurnoutVisibility)
  turnoutVisibility?: TurnoutVisibility;

  @ApiPropertyOptional({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" })
  @IsOptional() @IsEnum(ElectionVisibility)
  visibility?: ElectionVisibility;

  @ApiPropertyOptional() @IsOptional() @IsInt() @Min(-1) @Max(1440)
  turnoutRefreshMin?: number;

  @ApiPropertyOptional({ enum: BallotType }) @IsOptional() @IsEnum(BallotType)
  ballotType?: BallotType;

  @ApiPropertyOptional({ enum: KeyMode, description: "키 방식. 방식이나 keyThreshold 가 바뀌면 위원이 낸 키와 진행하던 키 절차를 버리고 새로 시작한다" })
  @IsOptional() @IsEnum(KeyMode)
  keyMode?: KeyMode;

  @ApiPropertyOptional({ description: "THRESHOLD 에서 개표에 필요한 위원 수 t (2 이상)" })
  @IsOptional() @IsInt() @Min(1) @Max(32)
  keyThreshold?: number;

  @ApiPropertyOptional({ type: Object, description: "주면 다자 승인 설정 전체를 바꾼다" }) @IsOptional() @IsObject()
  approvalRules?: Record<string, unknown>;
}

export class TrusteesRequest {
  @ApiProperty({ type: [String], description: "개표 위원의 사용자 id. 순서가 위원 번호(0부터)가 된다" })
  @IsArray() @ArrayMaxSize(20) @ArrayUnique() @IsString({ each: true })
  userIds!: string[];
}

const SCALAR = /^[0-9a-f]{64}$/;

export class ProofInput {
  @ApiProperty() @Matches(SCALAR) c!: string;
  @ApiProperty() @Matches(SCALAR) z!: string;
}

export class TrusteeKeyRequest {
  @ApiProperty({ description: "hᵢ = g^xᵢ (16진 64자)" }) @Matches(SCALAR)
  h!: string;

  @ApiProperty({ type: ProofInput }) @ValidateNested() @Type(() => ProofInput)
  pok!: ProofInput;
}

const KEYGEN_KINDS = ["key", "deal", "confirm", "complaint"] as const;

export class KeygenPostRequest {
  @ApiProperty({ description: "기록을 만들 때 본 키 절차의 이름. 그사이 절차가 다시 시작됐으면 409 KEYGEN_RESTARTED" })
  @IsString() @Matches(/^[A-Za-z0-9._-]{1,64}$/)
  ceremony!: string;

  @ApiProperty({ enum: KEYGEN_KINDS, description: "key: 통신 키, deal: 분배, confirm: 확인, complaint: 불만" })
  @IsIn(KEYGEN_KINDS)
  kind!: (typeof KEYGEN_KINDS)[number];

  @ApiProperty({ type: Object, description: "gpyo-crypto 의 dkgStep 이 만든 기록 그대로 (PROTOCOL.md 9.3절). 서버는 dkgAccept 로 확인한다" })
  @IsObject()
  record!: Record<string, unknown>;

  @ApiPropertyOptional({ description: "kind 가 key 일 때: 위원이 간직한 비밀의 식별값(16진 64자). 보관소에 맡긴 것 가운데 이 절차에 쓴 비밀을 가리킨다" })
  @IsOptional() @Matches(SCALAR)
  keyId?: string;
}

export class TokenRequest {
  @ApiProperty({ description: "가린 값 (16진). 발급 키의 법 n 과 같은 길이" })
  @Matches(/^[0-9a-f]+$/) @MaxLength(2048)
  blinded!: string;
}

// ── 응답 ──

export class TokenResponse {
  @ApiProperty({ description: "가린 값에 대한 서명 (16진)" }) blindSig!: string;
}

export class ElectionOrgDto {
  @ApiProperty({ description: "단체 이름. personal 이면 투표를 만든 사람의 이름" }) name!: string;
  @ApiProperty({ description: "시스템 관리자가 확인한 단체인지. personal 이면 늘 false" }) verified!: boolean;
  @ApiProperty({ description: "단체 없이 개인이 만든 투표인지" }) personal!: boolean;
}

export class ElectionListItem {
  @ApiProperty() id!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ type: ElectionOrgDto, description: "선거를 연 단체. 단체 없이 만든 투표면 만든 사람" }) org!: ElectionOrgDto;
  @ApiProperty({ enum: ["DRAFT", "FROZEN", "OPEN", "CLOSED", "TALLIED", "PUBLISHED", "CLOSED_UNOPENED", "CANCELLED", "INVALIDATED"] }) status!: string;
  @ApiProperty({ format: "date-time" }) opensAt!: Date;
  @ApiProperty({ format: "date-time" }) closesAt!: Date;
  @ApiProperty({ enum: BallotType }) ballotType!: BallotType;
  @ApiProperty() eligible!: boolean;
  @ApiProperty({ enum: ELECTORATE_MODES }) electorateMode!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) tokenIssuedAt!: Date | null;
  @ApiProperty({ description: "내가 이 선거의 개표 위원인지" }) trustee!: boolean;
  @ApiProperty({ description: "내가 이 선거의 관리 권한(진행 현황 조회 등)을 가졌는지" }) canManage!: boolean;
}

export class MyTrusteeDto {
  @ApiProperty({ description: "위원 번호. trusteeKeygen(선거 id, index) 에 쓴다" }) index!: number;
  @ApiProperty({ description: "전원 방식: 공개키를 냈는지. 문턱 방식: 키 절차의 첫 기록(통신 키)을 올렸는지" }) keySubmitted!: boolean;
  @ApiPropertyOptional({ description: "문턱 방식에서만: 내가 통신 키를 올릴 때 알려 준 비밀의 식별값. 보관소에서 이 값의 보관분을 찾는다" }) escrowKeyId?: string;
}

export class KeyModeDto {
  @ApiProperty({ enum: KeyMode, description: "ALL: 위원 전원이 모여야 개표한다. THRESHOLD: 위원 가운데 threshold 명이 모이면 개표한다(실험 기능)" }) mode!: KeyMode;
  @ApiProperty({ type: Number, nullable: true, description: "THRESHOLD 에서 개표에 필요한 위원 수. ALL 이면 null" }) threshold!: number | null;
  @ApiProperty({ description: "개표 위원 수" }) trustees!: number;
}

export class ClosingDto {
  @ApiProperty({ description: "마감한 게시판의 기록 수 (재투표를 포함한, 받은 표의 줄 수)" }) entries!: number;
  @ApiProperty({ description: "마감한 게시판의 마지막 체인 해시 (기록이 없으면 체인의 시작값)" }) head!: string;
  @ApiProperty({ format: "date-time", description: "투표함에서 이 값을 읽어 적은 시각" }) recordedAt!: Date;
  @ApiProperty({ type: Number, nullable: true, description: "그때 이 서비스가 발급한 투표권 수. 기록 수가 이보다 크게 모자라면 공고를 적지 않는다(closingBlocked). 이 값을 두기 전에 적은 공고면 null" }) issued!: number | null;
}

export class ClosingBlockDto {
  @ApiProperty({ enum: ["BOARD_SHORT", "BOARD_REWRITTEN"], description: "BOARD_SHORT: 게시판의 기록 수가 발급한 투표권 수보다 오차 한도를 넘게 모자란다. BOARD_REWRITTEN: 투표 중에 본 게시판과 이어지지 않는다" }) code!: string;
  @ApiProperty({ description: "투표함이 답한 기록 수" }) entries!: number;
  @ApiProperty({ description: "이 서비스가 발급한 투표권 수" }) issued!: number;
  @ApiProperty({ description: "받아들이는 오차의 건수 (rules.errorLimitPct)" }) allowed!: number;
  @ApiProperty({ type: Number, nullable: true, description: "앞서 이 서비스가 본 가장 큰 기록 수. 본 적이 없으면 null" }) observedEntries!: number | null;
}

export class TrusteeKeyDto {
  @ApiProperty({ description: "위원 번호(0부터)" }) index!: number;
  @ApiPropertyOptional({ description: "위원의 이름. 로그인해서 이 선거를 볼 수 있는 사람에게만 온다(로그인 없이 보는 마감 공고에는 빠진다)" }) name?: string;
  @ApiProperty({ type: String, nullable: true, description: "위원 키의 지문 = SHA-256('gpyo/trustee-key|' + 공개키 16진). 아직 키를 내지 않았으면 null" }) keyFingerprint!: string | null;
}

export class ClosingResponse {
  @ApiProperty() id!: string;
  @ApiProperty() status!: string;
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" }) visibility!: ElectionVisibility;
  @ApiProperty({ type: KeyModeDto, nullable: true, description: "개표 위원 키의 방식과 위원 수. 기명투표면 null" }) keyMode!: KeyModeDto | null;
  @ApiProperty({ type: String, nullable: true, description: "선거 공개키 (16진)" }) publicKey!: string | null;
  @ApiProperty({ type: ClosingDto, nullable: true, description: "마감 공고. 투표가 끝나기 전이거나 투표함에서 아직 읽지 못했으면 null" }) closing!: ClosingDto | null;
  @ApiProperty({ type: ClosingBlockDto, nullable: true, description: "마감 공고를 적지 못한 이유. 이 값이 있으면 개표 위원은 복호화하지 않는다" }) closingBlocked!: ClosingBlockDto | null;
  @ApiProperty({ type: String, nullable: true, description: "선거 정의의 지문 = SHA-256('gpyo/election|' + 키를 정렬한 ElectionJson). 기명투표면 null" }) electionFingerprint!: string | null;
  @ApiProperty({ type: [TrusteeKeyDto], description: "개표 위원의 번호와 키 지문 (이름 없음). 기명투표면 빈 배열" }) trustees!: TrusteeKeyDto[];
}

export class KeygenVerdictDto {
  @ApiProperty({ description: "불만을 낸 위원 번호" }) by!: number;
  @ApiProperty({ description: "불만의 상대 위원 번호" }) against!: number;
  @ApiProperty({ description: "공개된 값으로 누구나 확인한 판정: 틀린 몫을 보냈으면 against, 거짓 불만이면 by" }) atFault!: number;
}

const KEYGEN_STAGES = ["keys", "deals", "confirms", "complete", "aborted"] as const;

export class KeygenSubmittedDto {
  @ApiProperty({ type: [Boolean], description: "위원 번호 순서로, 통신 키를 올렸는지" }) keys!: boolean[];
  @ApiProperty({ type: [Boolean] }) deals!: boolean[];
  @ApiProperty({ type: [Boolean] }) confirms!: boolean[];
}

export class KeygenSummaryDto {
  @ApiProperty({ description: "키 절차의 이름. 다시 시작할 때마다 바뀐다" }) ceremony!: string;
  @ApiProperty({ enum: KEYGEN_STAGES, description: "keys: 통신 키를 모으는 중, deals: 분배를 모으는 중, confirms: 확인을 모으는 중, complete: 끝남, aborted: 불만 제기로 무효" }) stage!: string;
  @ApiProperty({ type: [Number], description: "지금 단계에서 아직 올리지 않은 위원 번호" }) waiting!: number[];
  @ApiProperty({ type: [KeygenVerdictDto], description: "올라온 불만과 그 판정. 하나라도 있으면 이 절차는 무효다" }) verdicts!: KeygenVerdictDto[];
  @ApiProperty({ type: KeygenSubmittedDto }) submitted!: KeygenSubmittedDto;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) startedAt!: Date | null;
}

export class KeygenTrusteeDto {
  @ApiProperty() index!: number;
  @ApiProperty() name!: string;
}

export class KeygenView {
  @ApiProperty() id!: string;
  @ApiProperty() status!: string;
  @ApiProperty({ enum: KeyMode }) mode!: KeyMode;
  @ApiProperty({ type: Number, nullable: true, description: "개표에 필요한 위원 수 t" }) threshold!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "내 위원 번호. 위원이 아니면 null" }) me!: number | null;
  @ApiProperty({ type: [KeygenTrusteeDto], description: "위원 번호와 이름" }) trustees!: KeygenTrusteeDto[];
  @ApiProperty({ type: Object, nullable: true, description: "지금까지의 기록 (gpyo-crypto 의 KeygenJson). 아직 오지 않은 자리는 null. 절차를 시작할 수 없는 설정이면 전체가 null" }) keygen!: unknown;
  @ApiProperty({ type: String, nullable: true, enum: KEYGEN_STAGES }) stage!: string | null;
  @ApiProperty({ type: [Number] }) waiting!: number[];
  @ApiProperty({ type: [KeygenVerdictDto] }) verdicts!: KeygenVerdictDto[];
  @ApiProperty({ type: String, nullable: true, description: "절차가 끝났을 때의 선거 공개키 (16진). 위원들이 서로 견주는 값" }) publicKey!: string | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) startedAt!: Date | null;
}

export class MeInElection {
  @ApiProperty() eligible!: boolean;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) tokenIssuedAt!: Date | null;
  @ApiProperty({ type: MyTrusteeDto, nullable: true }) trustee!: MyTrusteeDto | null;
  @ApiProperty({ type: [String], description: "이 선거에 대해 가진 권한" }) permissions!: string[];
}

export class MaterialDto {
  @ApiProperty({ enum: MATERIAL_KINDS, description: "POLICY: 정책자료집, POSTER: 포스터, OTHER: 기타 자료" }) kind!: MaterialKind;
  @ApiProperty() title!: string;
  @ApiProperty({ description: "https 주소" }) url!: string;
}

export class VoterOptionDto {
  @ApiProperty() label!: string;
  @ApiProperty({ type: Number, nullable: true }) number!: number | null;
  @ApiProperty({ type: [MaterialDto], description: "참고 자료 링크. 없으면 빈 배열" }) materials!: MaterialDto[];
}

export class RankedSettingsDto {
  @ApiProperty() depth!: number;
  @ApiProperty() allowBlank!: boolean;
  @ApiProperty({ enum: DENOMINATORS }) denominator!: string;
  @ApiProperty({ enum: TIE_BREAKS }) tieBreak!: string;
}

export class VoterContestDto {
  @ApiProperty() title!: string;
  @ApiProperty() type!: string;
  @ApiPropertyOptional({ type: RankedSettingsDto, description: "RANKED 문항의 설정(기본값을 채운 값). 다른 유형에는 없다" }) ranked?: unknown;
  @ApiProperty({ type: [VoterOptionDto], description: "ElectionJson.contests[].options 와 같은 순서" }) options!: VoterOptionDto[];
}

export class ForcedTallyDto {
  @ApiProperty({ format: "date-time" }) decidedAt!: Date;
  @ApiProperty({ description: "선거 관리자가 적은 이유" }) reason!: string;
}

export class ExtensionDto {
  @ApiProperty({ description: "몇 번째 연장인지 (1부터)" }) round!: number;
  @ApiProperty({ format: "date-time", description: "연장 전의 종료 시각" }) previousClosesAt!: Date;
  @ApiProperty({ format: "date-time", description: "연장한 종료 시각" }) closesAt!: Date;
  @ApiProperty({ type: String, nullable: true }) reason!: string | null;
  @ApiProperty({ format: "date-time", description: "연장을 확정한 시각" }) decidedAt!: Date;
}

export class ElectionDetail {
  @ApiProperty() id!: string;
  @ApiProperty() title!: string;
  @ApiProperty({ type: ElectionOrgDto, description: "선거를 연 단체. 단체 없이 만든 투표면 만든 사람" }) org!: ElectionOrgDto;
  @ApiProperty({ type: Object, nullable: true, description: "gpyo-crypto 의 ElectionJson. 확정 전에는 null" }) election!: unknown;
  @ApiProperty({ type: [VoterContestDto], description: "문항과 선택지, 선택지별 참고 자료. 초안에서도 온다" }) contests!: VoterContestDto[];
  @ApiProperty({ enum: ["DRAFT", "FROZEN", "OPEN", "CLOSED", "TALLIED", "PUBLISHED", "CLOSED_UNOPENED", "CANCELLED", "INVALIDATED"] }) status!: string;
  @ApiProperty({ format: "date-time" }) opensAt!: Date;
  @ApiProperty({ format: "date-time" }) closesAt!: Date;
  @ApiProperty({ description: "투표함(gpyo-box) 주소" }) boxUrl!: string;
  @ApiProperty({ type: Object }) rules!: unknown;
  @ApiProperty({ enum: TurnoutVisibility }) turnoutVisibility!: TurnoutVisibility;
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" }) visibility!: ElectionVisibility;
  @ApiProperty() turnoutRefreshMin!: number;
  @ApiProperty({ enum: BallotType }) ballotType!: BallotType;
  @ApiProperty({ enum: ELECTORATE_MODES, description: "OPEN 이면 명부 없이 로그인한 모든 사용자가 참여한다" }) electorateMode!: string;
  @ApiProperty({ type: Number, nullable: true, description: "전체 학생 수 (명부 없는 선거). 아니면 null" }) electorateTotal!: number | null;
  @ApiProperty({ type: String, nullable: true, description: "그 수의 출처" }) electorateNote!: string | null;
  @ApiProperty({ type: [ExtensionDto], description: "연장 이력. 연장한 적이 없으면 빈 배열" }) extensions!: ExtensionDto[];
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "취소·미개표 종결·무효 처리한 시각" }) endedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true, description: "그 사유" }) endedReason!: string | null;
  @ApiProperty({ type: ForcedTallyDto, nullable: true, description: "개표 기준에 못 미쳤지만 개표하기로 했으면 그 시각과 이유. 아니면 null" }) forcedTally!: ForcedTallyDto | null;
  @ApiProperty({ type: KeyModeDto, nullable: true, description: "개표 위원 키의 방식과 위원 수. 기명투표면 null" }) keyMode!: KeyModeDto | null;
  @ApiProperty({ type: String, nullable: true, description: "선거 공개키 (16진). 전원 방식은 확정한 뒤, 문턱 방식은 키 절차가 끝난 뒤에 정해진다" }) publicKey!: string | null;
  @ApiProperty({ type: ClosingDto, nullable: true, description: "마감 공고. 투표가 끝난 뒤 투표함에서 읽어 적은 게시판의 기록 수와 마지막 체인 해시" }) closing!: ClosingDto | null;
  @ApiProperty({ type: String, nullable: true, description: "선거 정의의 지문 = SHA-256('gpyo/election|' + 키를 정렬한 ElectionJson). 확정 전이거나 기명투표면 null" }) electionFingerprint!: string | null;
  @ApiProperty({ type: [TrusteeKeyDto], description: "누가 표를 열 수 있는가: 개표 위원의 번호, 이름, 키 지문. 기명투표면 빈 배열" }) trustees!: TrusteeKeyDto[];
  @ApiProperty({ type: MeInElection }) me!: MeInElection;
}

export class TurnoutResponse {
  @ApiPropertyOptional({ description: "선거인 수. 30명 미만이면 빠진다" }) electorate?: number;
  @ApiPropertyOptional({ description: "투표권을 받은 사람 수. 30명 미만이면 빠진다" }) voted?: number;
  @ApiPropertyOptional({ enum: ["OPEN"], description: "명부 없는 선거(로그인한 모든 사용자)에만 온다. 이때 electorate 는 관리자가 적은 전체 학생 수다" }) electorateMode?: "OPEN";
  @ApiPropertyOptional({ type: String, nullable: true, description: "전체 학생 수의 출처 (명부 없는 선거)" }) electorateNote?: string | null;
  @ApiPropertyOptional({ description: "무효로 표시한 참여자 수 (명부 없는 선거)" }) invalid?: number;
  @ApiPropertyOptional({ description: "유효 참여 수 = voted − invalid (명부 없는 선거). 투표율과 개표 기준은 이 수로 견준다" }) valid?: number;
  @ApiProperty({ type: Number, nullable: true, description: "투표율(%). '마감 후에만' 설정이거나 선거인이 30명 미만이면 마감 전에는 null" }) pct!: number | null;
  @ApiProperty({ type: Number, nullable: true }) quorumPct!: number | null;
  @ApiProperty({ type: Boolean, nullable: true }) quorumMet!: boolean | null;
  @ApiProperty() status!: string;
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" }) visibility!: ElectionVisibility;
  @ApiProperty({ enum: TurnoutVisibility, description: "투표율 페이지의 공개 범위. 선거의 공개 범위를 지난 사람에게 한 번 더 적용한다" }) turnoutVisibility!: TurnoutVisibility;
  @ApiProperty({ format: "date-time" }) closesAt!: Date;
  @ApiPropertyOptional({ description: "투표 기간을 연장한 횟수. 연장한 적이 없으면 빠진다" }) extensions?: number;
  @ApiPropertyOptional({ type: () => [MilestoneDto], description: "투표율 마일스톤(낮은 것부터). 두지 않았으면 빠진다. 개표를 막지 않는 표시일 뿐이다" }) milestones?: MilestoneDto[];
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "값을 계산한 시각" }) updatedAt!: Date | null;
}

export class OptionDto {
  @ApiProperty() label!: string;
  @ApiProperty({ type: Number, nullable: true }) number!: number | null;
  @ApiProperty({ type: Object, nullable: true }) detail!: unknown;
}

export class ContestDto {
  @ApiProperty() title!: string;
  @ApiProperty() type!: string;
  @ApiProperty({ type: Object, nullable: true }) winRule!: unknown;
  @ApiPropertyOptional({ type: RankedSettingsDto, description: "RANKED 문항의 설정(기본값을 채운 값). 다른 유형에는 없다" }) ranked?: unknown;
  @ApiProperty({ type: [OptionDto] }) options!: OptionDto[];
}

export class TrusteeStatusDto {
  @ApiProperty() index!: number;
  @ApiProperty() userId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ description: "전원 방식: 공개키를 냈는지. 문턱 방식: 키 절차의 세 단계를 모두 마쳤는지" }) keySubmitted!: boolean;
  @ApiProperty({ description: "투표함에 부분 복호화를 냈는지. 투표함에서 읽지 못하면 false" }) decryptionSubmitted!: boolean;
}

export class ElectionAdminView {
  @ApiProperty() id!: string;
  @ApiProperty({ description: "선거를 연 단체의 id. org.personal 이면 단체가 아니라서 /orgs 의 어떤 경로에도 쓸 수 없다" }) orgId!: string;
  @ApiProperty({ type: ElectionOrgDto, description: "선거를 연 단체. 단체 없이 만든 투표면 만든 사람" }) org!: ElectionOrgDto;
  @ApiProperty() title!: string;
  @ApiProperty() status!: string;
  @ApiProperty({ format: "date-time" }) opensAt!: Date;
  @ApiProperty({ format: "date-time" }) closesAt!: Date;
  @ApiProperty({ type: [ContestDto] }) contests!: ContestDto[];
  @ApiProperty({ type: Object }) rules!: unknown;
  @ApiProperty({ type: String, nullable: true }) groupVersionId!: string | null;
  @ApiProperty({ type: String, nullable: true }) categoryFilter!: string | null;
  @ApiProperty({ enum: TurnoutVisibility }) turnoutVisibility!: TurnoutVisibility;
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" }) visibility!: ElectionVisibility;
  @ApiProperty() turnoutRefreshMin!: number;
  @ApiProperty({ enum: BallotType }) ballotType!: BallotType;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) frozenAt!: Date | null;
  @ApiProperty({ type: String, nullable: true, description: "선거인 명부 해시. 확정할 때 정해지고, 투표 시작 전에 명부를 고치면 고친 명부의 값으로 바뀐다" }) rosterHash!: string | null;
  @ApiPropertyOptional({ description: "확정한 뒤 명부를 비운 상태. 명부가 다시 생길 때까지 투표가 열리지 않는다" }) electorateEmpty?: boolean;
  @ApiProperty({ type: Number, nullable: true, description: "선거인 수. 확정 전에는 null. 명부 없는 선거에서는 전체 학생 수" }) electorate!: number | null;
  @ApiProperty({ enum: ELECTORATE_MODES }) electorateMode!: string;
  @ApiProperty({ type: Number, nullable: true, description: "전체 학생 수 (명부 없는 선거). 초안에서는 아직 적지 않았을 수 있다" }) electorateTotal!: number | null;
  @ApiProperty({ type: String, nullable: true, description: "그 수의 출처" }) electorateNote!: string | null;
  @ApiProperty({ type: Number, nullable: true, description: "무효로 표시한 참여자 수 (명부 없는 선거). 확정 전에는 null" }) invalid!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "유효 참여 수 = issued − invalid. 개표 기준은 이 수로 견준다" }) valid!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "투표권 발급 수" }) issued!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "투표함의 게시판 기록 수. 투표함에서 읽지 못하면 null" }) boxBallots!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "boxBallots 와 같은 값" }) ballots!: number | null;
  @ApiProperty({ type: String, nullable: true, description: "투표함이 알려 준 상태. TALLIED 면 위원 전원이 복호화를 냈다는 뜻" }) boxStatus!: string | null;
  @ApiProperty({ type: [TrusteeStatusDto] }) trustees!: TrusteeStatusDto[];
  @ApiProperty({ type: Object, description: "행위별 승인자 수" }) approvalRules!: unknown;
  @ApiProperty({ type: [ExtensionDto] }) extensions!: ExtensionDto[];
  @ApiProperty({ type: String, format: "date-time", nullable: true }) endedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true }) endedReason!: string | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "개표 기준 충족을 확인해 복호화 제출을 연 시각. 강제 개표로 열었으면 그 시각" }) tallyReleasedAt!: Date | null;
  @ApiProperty({ type: ForcedTallyDto, nullable: true, description: "개표 기준에 못 미쳤지만 개표하기로 했으면 그 시각과 이유. 아니면 null" }) forcedTally!: ForcedTallyDto | null;
  @ApiProperty({ type: Number, nullable: true, description: "확정 뒤 제외한 선거인 수" }) excluded!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: "개표 기준(%). 없으면 null" }) quorumPct!: number | null;
  @ApiProperty({ type: Boolean, nullable: true, description: "지금 투표율이 개표 기준을 넘었는지. 기준이 없거나 확정 전이면 null" }) quorumMet!: boolean | null;
  @ApiProperty({ type: KeyModeDto, nullable: true, description: "개표 위원 키의 방식. 기명투표면 null" }) keyMode!: KeyModeDto | null;
  @ApiProperty({ type: String, nullable: true, description: "선거 공개키 (16진)" }) publicKey!: string | null;
  @ApiProperty({ type: KeygenSummaryDto, nullable: true, description: "문턱 방식의 키 절차 진행 상태. 전원 방식이거나 아직 시작할 수 없는 설정(위원이 필요한 수보다 적음)이면 null" }) keygen!: KeygenSummaryDto | null;
  @ApiProperty({ type: Number, nullable: true, description: "개표에 필요한 부분 복호화 수. 전원 방식은 위원 수, 문턱 방식은 threshold. 기명투표면 null" }) decryptionsRequired!: number | null;
  @ApiProperty({ type: ClosingDto, nullable: true, description: "마감 공고" }) closing!: ClosingDto | null;
  @ApiProperty({ type: ClosingBlockDto, nullable: true, description: "마감 공고를 적지 못한 이유" }) closingBlocked!: ClosingBlockDto | null;
}

export class ResultResponse {
  @ApiProperty({ enum: ["PUBLISHED", "CLOSED_UNOPENED", "CANCELLED", "INVALIDATED"], description: "PUBLISHED 가 아니면 개표 결과가 아니라 종결 공고다" }) status!: string;
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" }) visibility!: ElectionVisibility;
  @ApiProperty({ enum: BallotType }) ballotType!: BallotType;
  @ApiProperty({ type: "array", nullable: true, items: { type: "array", items: { type: "number" } }, description: "[문항][칸] 득표. 칸은 단일 선택·찬반이면 선택지, 순위 선택이면 순위 조합이다(조합의 순서는 outcome.contests[k].ranked.tuples). 표를 열지 않았으면 null" }) counts!: number[][] | null;
  @ApiProperty({ type: Object, nullable: true, description: "투표율·개표 기준·문항별 최다 득표(contests)와 당선·가결 판정(decisions). 순위 선택 문항은 contests[k].type 이 \"ranked\" 이고 contests[k].ranked 에 단계별 탈락·이양 결과가 있다" }) outcome!: unknown;
  @ApiProperty({ type: Number, nullable: true }) electorate!: number | null;
  @ApiProperty({ type: Number, nullable: true }) issued!: number | null;
  @ApiProperty({ type: Number, nullable: true }) ballots!: number | null;
  @ApiProperty({ type: String, nullable: true }) boardHeadHash!: string | null;
  @ApiPropertyOptional({ type: String, format: "date-time", nullable: true }) publishedAt?: Date | null;
  @ApiProperty({ type: [ExtensionDto] }) extensions!: ExtensionDto[];
  @ApiProperty({ type: String, format: "date-time", nullable: true }) endedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true, description: "미개표 종결·취소·무효 처리의 사유" }) endedReason!: string | null;
  @ApiProperty({ type: ForcedTallyDto, nullable: true, description: "개표 기준에 못 미쳤지만 개표하기로 했으면 그 시각과 이유. 아니면 null" }) forcedTally!: ForcedTallyDto | null;
}

export class OpenBallotBody {
  @ApiProperty({ type: [Number], description: "문항마다 고른 선택지의 순번(0부터)" })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @IsInt({ each: true }) @Min(0, { each: true })
  choices!: number[];
}

export class MyOpenBallot {
  @ApiProperty({ type: [Number], nullable: true, description: "내가 낸 선택. 아직 내지 않았으면 null" }) choices!: number[] | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) castAt!: Date | null;
}

export class OpenBallotRow {
  @ApiProperty() studentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
  @ApiProperty({ type: [Number] }) choices!: number[];
  @ApiProperty({ description: "확정 뒤 제외된 선거인의 표. 집계에서 뺐다" }) excluded!: boolean;
}

export class OpenBallotList {
  @ApiProperty({ type: [VoterContestDto] }) contests!: VoterContestDto[];
  @ApiProperty({ type: [OpenBallotRow] }) ballots!: OpenBallotRow[];
}

export class ReleaseResponse {
  @ApiProperty() id!: string;
  @ApiProperty() status!: string;
  @ApiProperty({ description: "복호화 제출을 받는 상태인지" }) released!: boolean;
}

export class VisibilityRequest {
  @ApiProperty({ enum: ElectionVisibility, description: "공개 범위. PUBLIC = 주소를 아는 누구나, MEMBERS = 로그인한 사용자, ELECTORATE = 선거인·개표 위원·관리 권한이 있는 사람만" })
  @IsEnum(ElectionVisibility)
  visibility!: ElectionVisibility;
}

export class VisibilityResponse {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ElectionVisibility }) visibility!: ElectionVisibility;
  @ApiProperty({ description: "값이 바뀌었는지. 같은 값을 다시 보내면 false 이고 감사 기록도 남지 않는다" }) changed!: boolean;
}

export class IdResponse {
  @ApiProperty() id!: string;
  @ApiProperty() status!: string;
}

export class TallyVerifyingDto {
  @ApiProperty({ description: "앞에서부터 검증을 마친 게시판 기록 수" }) verified!: number;
  @ApiProperty({ description: "게시판 기록 수" }) total!: number;
}

export class TallyResponse extends IdResponse {
  @ApiPropertyOptional({
    type: TallyVerifyingDto,
    description: "게시판 검증이 아직 끝나지 않았을 때만 온다(HTTP 202). 같은 요청을 다시 보내면 이어서 한다",
  })
  verifying?: TallyVerifyingDto;
}

export class TieBreakRequest {
  @ApiProperty({ description: "문항 번호(0부터)" }) @IsInt() @Min(0) @Max(63)
  contest!: number;

  @ApiProperty({ type: [Number], description: "선거관리 기구가 정한 탈락 순서(후보 번호, 0부터). 동률인 후보 가운데 앞에 적힌 후보가 먼저 탈락한다" })
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(128) @ArrayUnique() @IsInt({ each: true }) @Min(0, { each: true })
  order!: number[];
}

export class TrusteesResponse extends IdResponse {
  @ApiProperty({ type: [String], description: "공개키를 냈지만 위원 번호가 바뀌어 다시 내야 하는 위원의 사용자 id" }) resubmit!: string[];
}

/** 초안 파기의 결과. 지운 것의 수만 알려 준다. */
export class ElectionDeleteResponse {
  @ApiProperty() id!: string;
  @ApiProperty() deleted!: boolean;
  @ApiProperty() contests!: number;
  @ApiProperty() options!: number;
  @ApiProperty() trustees!: number;
  @ApiProperty({ description: "지운 위원 가운데 공개키를 냈던 사람 수" }) trusteeKeys!: number;
  @ApiProperty({ description: "위원이 계정 보관함에 맡겨 둔 비밀키 암호문 가운데 함께 지운 수" }) keyEscrows!: number;
  @ApiProperty({ description: "미리 떠 둔 선거인 명부의 줄 수" }) electorateEntries!: number;
  @ApiProperty() pendingActions!: number;
  @ApiProperty() approvals!: number;
  @ApiProperty() eligibilityRequests!: number;
  @ApiProperty({ description: "이 선거에만 걸려 있어 회수한 권한 수" }) revokedGrants!: number;
}

export class MilestoneDto {
  @ApiProperty({ description: "투표율(%). 0 초과 100 이하, 소수 첫째 자리까지" }) percent!: number;
  @ApiPropertyOptional({ description: "이름 (20자까지)" }) label?: string;
  @ApiProperty({ type: Boolean, nullable: true, description: "도달했는지. 투표율을 아직 공개하지 않으면 null" }) reached!: boolean | null;
  @ApiPropertyOptional({ description: "도달까지 남은 사람 수. 선거인이 30명 미만이거나 투표율을 아직 공개하지 않으면 빠진다" }) remaining?: number;
}
