-- 문턱 방식(t-of-n)의 개표 위원 키와 마감 공고. 형과 열만 더한다: 이미 있는 선거는 모두 전원 방식(ALL)으로 남고 다른 값은 비어 있다.
CREATE TYPE "KeyMode" AS ENUM ('ALL', 'THRESHOLD');

ALTER TABLE "Election" ADD COLUMN "keyMode" "KeyMode" NOT NULL DEFAULT 'ALL';
ALTER TABLE "Election" ADD COLUMN "keyThreshold" INTEGER;
ALTER TABLE "Election" ADD COLUMN "keygen" JSONB;
ALTER TABLE "Election" ADD COLUMN "keygenStartedAt" TIMESTAMP(3);
ALTER TABLE "Election" ADD COLUMN "closingEntries" INTEGER;
ALTER TABLE "Election" ADD COLUMN "closingHead" TEXT;
ALTER TABLE "Election" ADD COLUMN "closingRecordedAt" TIMESTAMP(3);
