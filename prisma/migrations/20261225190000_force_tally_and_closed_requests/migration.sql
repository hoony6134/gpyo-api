-- 개표 기준 미달 강제 개표와, 선거가 끝나 심사하지 않고 닫힌 이의신청.
ALTER TYPE "ActionKind" ADD VALUE 'FORCE_TALLY';
ALTER TYPE "RequestStatus" ADD VALUE 'CLOSED';

ALTER TABLE "Election" ADD COLUMN "tallyForcedAt" TIMESTAMP(3), ADD COLUMN "tallyForcedReason" TEXT;
