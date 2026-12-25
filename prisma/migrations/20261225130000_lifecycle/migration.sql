-- 연장·미개표 종결·무효 처리·다자 승인. 기존 행은 그대로 두고 값과 열만 더한다.
ALTER TYPE "ElectionStatus" ADD VALUE IF NOT EXISTS 'INVALIDATED';
ALTER TYPE "ActionStatus" ADD VALUE IF NOT EXISTS 'WITHDRAWN';

ALTER TABLE "Election" ADD COLUMN "tallyReleasedAt" TIMESTAMP(3);
ALTER TABLE "Election" ADD COLUMN "endedAt" TIMESTAMP(3);
ALTER TABLE "Election" ADD COLUMN "endedReason" TEXT;

ALTER TABLE "Extension" ADD COLUMN "reason" TEXT;
ALTER TABLE "Extension" ADD COLUMN "decidedById" TEXT;
