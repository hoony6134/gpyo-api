-- 투표 시작 전 선거인 명부 수정. 열만 더하고, 이미 확정한 선거는 확정 시각을 스냅숏 시각으로 채운다.
ALTER TABLE "Election" ADD COLUMN "electorateTakenAt" TIMESTAMP(3);
ALTER TABLE "Election" ADD COLUMN "electorateEmpty" BOOLEAN NOT NULL DEFAULT false;

UPDATE "Election" SET "electorateTakenAt" = "frozenAt" WHERE "frozenAt" IS NOT NULL;
