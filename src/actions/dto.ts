import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsISO8601, IsNotEmpty, IsOptional, IsString, Matches, MaxLength } from "class-validator";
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

export class PendingActionDto {
  @ApiProperty() id!: string;
  @ApiProperty() electionId!: string;
  @ApiProperty() electionTitle!: string;
  @ApiProperty({ enum: ["EXTEND", "EARLY_CLOSE", "CANCEL", "CLOSE_UNOPENED", "INVALIDATE", "EXPORT_VOTER_LIST", "ROSTER_CHANGE_AFTER_FREEZE"] }) kind!: string;
  @ApiProperty({ enum: ["PENDING", "EXECUTED", "REJECTED", "EXPIRED", "WITHDRAWN"] }) status!: string;
  @ApiProperty() reason!: string;
  @ApiProperty({ type: String, format: "date-time", nullable: true, description: "연장이면 새 종료 시각" }) closesAt!: string | null;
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

export class VoterRowDto {
  @ApiProperty() studentId!: string;
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) category!: string | null;
}

export class VoterListResponse extends ActionResponse {
  @ApiPropertyOptional({ type: [VoterRowDto], description: "투표권을 받은 선거인. 승인을 기다리는 중이면 없다" }) rows?: VoterRowDto[];
}
