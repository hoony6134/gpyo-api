import { ApiProperty, ApiPropertyOptional } from "@nestjs/swagger";
import { Transform } from "class-transformer";
import { IsIn, IsNotEmpty, IsOptional, IsString, MaxLength } from "class-validator";

/** 유권자가 고를 수 있는 신청 유형. 투표권 재발급(REISSUE_TOKEN)은 이 창구로 받지 않는다. */
export const FILE_KINDS = ["NOT_ON_ROSTER", "WRONG_CATEGORY", "OTHER"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

export const REASON_MAX = 500;

const trim = ({ value }: { value: unknown }) => (typeof value === "string" ? value.trim() : value);

export class FileRequestBody {
  @ApiProperty({ description: "사유. 앞뒤 공백을 뺀 1–500자", maxLength: REASON_MAX })
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(REASON_MAX)
  reason!: string;

  @ApiPropertyOptional({ enum: FILE_KINDS, default: "NOT_ON_ROSTER" })
  @IsOptional() @IsIn(FILE_KINDS)
  kind?: FileKind;
}

export class ApproveBody {
  @ApiPropertyOptional({ description: "처리 사유 (선택). 신청자에게 보인다", maxLength: REASON_MAX })
  @IsOptional() @Transform(trim) @IsString() @MaxLength(REASON_MAX)
  note?: string;
}

export class RejectBody {
  @ApiProperty({ description: "반려 사유. 앞뒤 공백을 뺀 1–500자. 신청자에게 보인다", maxLength: REASON_MAX })
  @Transform(trim) @IsString() @IsNotEmpty() @MaxLength(REASON_MAX)
  note!: string;
}

export class MyRequestDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ["NOT_ON_ROSTER", "WRONG_CATEGORY", "REISSUE_TOKEN", "OTHER"] }) kind!: string;
  @ApiProperty() reason!: string;
  @ApiProperty({ enum: ["PENDING", "APPROVED", "REJECTED", "CLOSED"], description: "CLOSED 는 선거가 끝나 심사하지 않고 닫힌 신청이다. 반려가 아니며 note 와 decidedBy 가 없다" }) status!: string;
  @ApiProperty({ format: "date-time" }) createdAt!: Date;
  @ApiProperty({ type: String, format: "date-time", nullable: true }) decidedAt!: Date | null;
  @ApiProperty({ type: String, nullable: true, description: "심사자가 남긴 사유. 처리 전이거나 남기지 않았으면 null" }) note!: string | null;
}

export class MyRequestState {
  @ApiProperty({ type: String, nullable: true, description: "선거 제목. 확정 전이면 null" }) electionTitle!: string | null;
  @ApiProperty() status!: string;
  @ApiProperty({ description: "지금 선거인 명부에 있는지" }) eligible!: boolean;
  @ApiProperty({ description: "지금 새 신청을 낼 수 있는지" }) canRequest!: boolean;
  @ApiProperty({
    type: String, nullable: true,
    enum: ["ALREADY_ELIGIBLE", "REQUEST_PENDING", "ELECTION_NOT_FROZEN", "REQUESTS_CLOSED", "REQUEST_LIMIT", "STUDENT_ID_REQUIRED", "MARKED_INELIGIBLE"],
    description: "신청할 수 없는 이유의 코드. 신청할 수 있으면 null",
  })
  blockedBy!: string | null;
  @ApiProperty({ format: "date-time", description: "신청과 승인의 마감 = 투표 종료 시각" }) deadline!: Date;
  @ApiProperty({ type: MyRequestDto, nullable: true, description: "내가 낸 가장 최근 신청" }) request!: MyRequestDto | null;
}

export class ApplicantDto {
  @ApiProperty() name!: string;
  @ApiProperty({ type: String, nullable: true }) studentId!: string | null;
  @ApiProperty() email!: string;
}

export class ReviewItemDto extends MyRequestDto {
  @ApiProperty() electionId!: string;
  @ApiProperty() electionTitle!: string;
  @ApiProperty() electionStatus!: string;
  @ApiProperty({ format: "date-time" }) closesAt!: Date;
  @ApiProperty({ type: ApplicantDto }) applicant!: ApplicantDto;
  @ApiProperty({ description: "내가 낸 신청이면 true. 스스로 처리할 수 없다" }) mine!: boolean;
  @ApiProperty({ description: "지금 승인할 수 있는지 (대기 중이고, 선거가 확정됐고, 투표가 끝나지 않았고, 내 신청이 아님)" }) approvable!: boolean;
  @ApiProperty({ type: String, nullable: true, description: "처리한 사람의 이름" }) decidedBy!: string | null;
  @ApiProperty({ description: "지금까지 모인 승인 수" }) approvals!: number;
  @ApiProperty({ description: "명부에 넣는 데 필요한 승인자 수 (선거 설정)" }) requiredApprovals!: number;
  @ApiProperty({ description: "내가 이미 승인했고 다른 심사자를 기다리는 중" }) approvedByMe!: boolean;
}

export class DecisionResponse {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ["APPROVED", "REJECTED", "PENDING"], description: "PENDING 이면 승인이 더 필요하다" }) status!: string;
  @ApiPropertyOptional({ description: "지금까지 모인 승인 수 (승인자 수가 2 이상인 선거에서만)" }) approvals?: number;
  @ApiPropertyOptional({ description: "필요한 승인자 수 (승인자 수가 2 이상인 선거에서만)" }) requiredApprovals?: number;
  @ApiPropertyOptional({ description: "승인 뒤의 선거인 수 (명부에 들어갔을 때만)" }) electorate?: number;
}

export class RequestSummary {
  @ApiProperty({ description: "확정 뒤 수동 승인으로 명부에 추가된 사람 수" }) approved!: number;
  @ApiProperty() rejected!: number;
  @ApiProperty({ description: "선거가 끝나 심사하지 않고 닫힌 신청 수" }) closed!: number;
  @ApiProperty() pending!: number;
  @ApiProperty({ type: Object, example: { NOT_ON_ROSTER: 2, OTHER: 1 }, description: "승인된 신청의 유형별 건수" })
  approvedByKind!: Record<string, number>;
  @ApiProperty({ description: "지금의 선거인 수 (확정 때의 명부 + 승인된 추가)" }) electorate!: number;
}
