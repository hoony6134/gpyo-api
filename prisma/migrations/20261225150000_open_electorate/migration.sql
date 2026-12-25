-- 명부 없는 선거(로그인한 모든 사용자). 열과 값만 더한다. 이미 있는 선거는 모두 명부 방식(ROSTER)이다.
CREATE TYPE "ElectorateMode" AS ENUM ('ROSTER', 'OPEN');
ALTER TYPE "MemberSource" ADD VALUE 'LOGIN';

ALTER TABLE "Election" ADD COLUMN "electorateMode" "ElectorateMode" NOT NULL DEFAULT 'ROSTER';
ALTER TABLE "Election" ADD COLUMN "electorateTotal" INTEGER;
ALTER TABLE "Election" ADD COLUMN "electorateNote" TEXT;
ALTER TABLE "Election" ADD COLUMN "participantsHash" TEXT;

ALTER TABLE "ElectorateEntry" ADD COLUMN "invalidAt" TIMESTAMP(3);
ALTER TABLE "ElectorateEntry" ADD COLUMN "invalidReason" TEXT;
ALTER TABLE "ElectorateEntry" ADD COLUMN "invalidById" TEXT;
CREATE INDEX "ElectorateEntry_electionId_invalidAt_idx" ON "ElectorateEntry"("electionId", "invalidAt");

ALTER TABLE "TurnoutSnapshot" ADD COLUMN "invalid" INTEGER NOT NULL DEFAULT 0;
