-- 이미 끝난 선거(취소, 미개표 종결, 무효)에 남아 있던 대기 건을 닫는다. 앞으로는 끝날 때 함께 닫힌다.
UPDATE "PendingAction" SET "status" = 'EXPIRED'
WHERE "status" = 'PENDING' AND "electionId" IN (SELECT "id" FROM "Election" WHERE "status" IN ('CANCELLED', 'CLOSED_UNOPENED', 'INVALIDATED'));

UPDATE "EligibilityRequest" SET "status" = 'REJECTED', "decidedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'PENDING' AND "electionId" IN (SELECT "id" FROM "Election" WHERE "status" IN ('CANCELLED', 'CLOSED_UNOPENED', 'INVALIDATED'));
