import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
import { REASON_MAX } from "../elections/lifecycle.service.js";

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class ReasonBody {
  @ApiProperty({ description: "사유. 앞뒤 공백을 뺀 1–500자. 공고와 감사 기록에 남는다", maxLength: REASON_MAX })
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(REASON_MAX)
  reason!: string;
}

export class OptionalReasonBody {
  @ApiPropertyOptional({ maxLength: REASON_MAX })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(REASON_MAX)
  reason?: string;
}

export class ExtendBody extends ReasonBody {
  @ApiProperty({ format: "date-time", description: "새 종료 시각" }) @IsISO8601({ strict: true })
  closesAt!: string;
}

export class ExcludeBody extends ReasonBody {
  @ApiProperty({ description: "제외할 선거인의 학번" }) @Transform(trim) @Matches(/^\d{4,12}$/)
  studentId!: string;
}

export class DecideActionBody {
  @ApiPropertyOptional({ description: "승인하면서 남길 말 (선택)", maxLength: REASON_MAX })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(REASON_MAX)
  note?: string;
}

export class RejectActionBody {
  @ApiProperty({ description: "반려하는 이유. 1–500자", maxLength: REASON_MAX })
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(REASON_MAX)
  note!: string;
}

export class ActionApprovalDto {
  @ApiProperty() approverId!: string;
  @ApiProperty() approverName!: string;
  @ApiProperty() approve!: boolean;
  @ApiProperty() note!: string;
  @ApiProperty({ format: "date-time" }) at!: Date;
}

export class ActionChangeDto {
  @ApiProperty({
    enum: ["EXCLUDE", "ADD", "UPDATE", "REMOVE", "RETAKE", "CLEAR", "MARK_INVALID", "MARK_VALID"],
    description: "EXCLUDE 는 선거인 제외, MARK_INVALID · MARK_VALID 는 명부 없는 선거의 참여자 무효 표시와 되돌리기, 나머지는 투표 시작 전 명부 수정",
  }) op!: string;
  @ApiPropertyOptional({ description: "무효 표시나 되돌리기의 대상 수" }) count?: number;
  @ApiProperty({ type: String, nullable: true }) studentId!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "추가·수정이면 새 이름, 삭제면 지울 사람의 이름" }) name!: string | null;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
  @ApiProperty({ type: Object, nullable: true, description: "수정이면 바꾸기 전 이름과 분류" }) was!: { name: string; category: string | null } | null;
  @ApiProperty({ type: String, nullable: true, description: "다시 가져오기면 명단 이름과 버전" }) rosterLabel!: string | null;
  @ApiProperty({ type: String, nullable: true, description: "다시 가져오기에서 쓸 분류 조건" }) categoryFilter!: string | null;
}

export class PendingActionDto {
  @ApiProperty() id!: string;
  @ApiProperty() electionId!: string;
  @ApiProperty() electionTitle!: string;
  @ApiProperty({ enum: ["EXTEND", "EARLY_CLOSE", "CANCEL", "CLOSE_UNOPENED", "INVALIDATE", "EXPORT_VOTER_LIST", "ROSTER_CHANGE_AFTER_FREEZE", "FREEZE", "FORCE_TALLY"] }) kind!: string;
  @ApiProperty({ enum: ["PENDING", "EXECUTED", "REJECTED", "EXPIRED", "WITHDRAWN"] }) status!: string;
  @ApiProperty() reason!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "연장이면 새 종료 시각" }) closesAt!: string | null;
  @ApiProperty({ type: ActionChangeDto, nullable: true, description: "명부를 바꾸는 요청이면 그 내용" }) change!: ActionChangeDto | null;
  @ApiProperty({ description: "명부를 볼 권한이 없는 사람에게는 명부를 바꾸는 요청의 대상(학번·이름·분류)과 사유를 싣지 않는다. 그렇게 가렸으면 true" }) redacted!: boolean;
  @ApiProperty() proposerId!: string;
  @ApiProperty() proposerName!: string;
  @ApiProperty({ description: "발의자 말고 필요한 승인 수" }) requiredApprovals!: number;
  @ApiProperty({ description: "지금까지 모인 승인 수" }) approvalCount!: number;
  @ApiProperty({ type: [ActionApprovalDto] }) approvals!: ActionApprovalDto[];
  @ApiProperty({ format: "date-time" }) createdAt!: Date;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) expiresAt!: Date | null;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) executedAt!: Date | null;
  @ApiProperty({ description: "내가 발의한 것. 스스로 승인할 수 없다" }) mine!: boolean;
  @ApiProperty({ description: "지금 내가 승인하거나 반려할 수 있는지" }) canDecide!: boolean;
}

export class ActionResponse {
  @ApiProperty() id!: string;
  @ApiProperty({ description: "선거의 지금 상태" }) status!: string;
  @ApiProperty({ type: PendingActionDto, nullable: true, description: "승인을 기다리는 중이면 그 요청. 바로 실행됐으면 null" })
  action!: PendingActionDto | null;
  @ApiPropertyOptional({ type: String, format: "date-time", description: "연장·조기 종료가 실행됐으면 새 종료 시각" }) closesAt?: Date;
}

export class ElectorateResponse extends ActionResponse {
  @ApiPropertyOptional({ description: "실행됐으면 바뀐 뒤의 선거인 수" }) electorate?: number;
  @ApiPropertyOptional({ description: "확정한 선거면 바뀐 뒤의 명부 해시" }) rosterHash?: string;
}

export class ElectorateChangeBody {
  @ApiProperty({ enum: ["ADD", "UPDATE", "REMOVE", "RETAKE", "CLEAR"] }) @IsIn(["ADD", "UPDATE", "REMOVE", "RETAKE", "CLEAR"])
  op!: string;
  @ApiPropertyOptional({ description: "사유. 확정한 선거에서는 꼭 적는다", maxLength: REASON_MAX })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(REASON_MAX)
  reason?: string;
  @ApiPropertyOptional({ description: "UPDATE, REMOVE: 명부 행 id" }) @IsOptional() @IsString() @MaxLength(64)
  entryId?: string;
  @ApiPropertyOptional({ description: "ADD: 학번" }) @IsOptional() @Transform(trim) @IsString() @MaxLength(20)
  studentId?: string;
  @ApiPropertyOptional({ description: "ADD, UPDATE: 이름" }) @IsOptional() @Transform(trim) @IsString() @MaxLength(100)
  name?: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: "ADD, UPDATE: 분류. 비우면 없음" }) @IsOptional() @Transform(trim) @IsString() @MaxLength(50)
  category?: string | null;
  @ApiPropertyOptional({ description: "RETAKE: 가져올 명단 버전. 없으면 선거에 지정된 명단" }) @IsOptional() @IsString() @MaxLength(64)
  groupVersionId?: string;
  @ApiPropertyOptional({ type: String, nullable: true, description: "RETAKE: 분류 조건. 빈 문자열이면 조건 없이 전부" }) @IsOptional() @Transform(trim) @IsString() @MaxLength(50)
  categoryFilter?: string | null;
  @ApiPropertyOptional({ description: "CLEAR: 확인용으로 적는 선거 제목" }) @IsOptional() @IsString() @MaxLength(300)
  title?: string;
}

export class ElectorateRowDto {
  @ApiProperty() id!: string;
  @ApiProperty() studentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
  @ApiProperty({ enum: ["UPLOAD", "MANUAL", "APPROVAL"] }) source!: string;
  @ApiProperty({ description: "확정 뒤 제외된 선거인" }) excluded!: boolean;
}

export class ElectorateListResponse {
  @ApiProperty() status!: string;
  @ApiProperty({ description: "명부 스냅숏이 있는지. 초안은 확정할 때 명단에서 뜨므로 없을 수 있다" }) snapshot!: boolean;
  @ApiProperty({ description: "선거인 수 (검색과 무관)" }) electorate!: number;
  @ApiProperty({ description: "검색에 맞는 행 수" }) total!: number;
  @ApiProperty() offset!: number;
  @ApiProperty() limit!: number;
  @ApiProperty({ description: "지금 내가 고칠 수 있는지" }) editable!: boolean;
  @ApiProperty({ type: String, nullable: true, enum: ["OPENED", "TOKENS_ISSUED"], description: "고칠 수 없게 잠긴 이유" }) lockedReason!: string | null;
  @ApiProperty({ description: "고칠 때 발의자 말고 필요한 승인 수. 0 이면 바로 실행된다" }) requiredApprovals!: number;
  @ApiProperty({ type: String, nullable: true }) groupVersionId!: string | null;
  @ApiProperty({ type: String, nullable: true }) categoryFilter!: string | null;
  @ApiProperty({ type: String, nullable: true }) rosterHash!: string | null;
  @ApiProperty({ type: [ElectorateRowDto] }) rows!: ElectorateRowDto[];
}

export class ParticipationRowDto {
  @ApiProperty() studentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
  @ApiProperty({ description: "비밀투표: 투표권을 받았다. 기명투표: 투표했다" }) done!: boolean;
  @ApiProperty() excluded!: boolean;
}

export class ParticipationCountsDto {
  @ApiProperty() electorate!: number;
  @ApiProperty() done!: number;
  @ApiProperty() pending!: number;
}

export class ParticipationResponse {
  @ApiProperty({ enum: ["TOKEN_ISSUED", "BALLOT_CAST"], description: "done 이 뜻하는 것. 비밀투표는 투표권 발급만 알 수 있다" }) basis!: string;
  @ApiProperty({ type: ParticipationCountsDto }) counts!: ParticipationCountsDto;
  @ApiProperty({ enum: ["all", "pending", "done"] }) filter!: string;
  @ApiProperty() total!: number;
  @ApiProperty() offset!: number;
  @ApiProperty() limit!: number;
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "승인받아 보는 중이면 열람이 끝나는 시각" }) accessUntil!: Date | null;
  @ApiProperty({ type: [ParticipationRowDto] }) rows!: ParticipationRowDto[];
}

export class ParticipationExportBody {
  @ApiPropertyOptional({ enum: ["all", "pending", "done"] }) @IsOptional() @IsIn(["all", "pending", "done"])
  filter?: string;
}

export class ParticipationExportResponse {
  @ApiProperty({ enum: ["TOKEN_ISSUED", "BALLOT_CAST"] }) basis!: string;
  @ApiProperty({ enum: ["all", "pending", "done"] }) filter!: string;
  @ApiProperty({ type: [ParticipationRowDto] }) rows!: ParticipationRowDto[];
}
