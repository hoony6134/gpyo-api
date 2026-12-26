-- 선거가 끝나면서 자동으로 닫힌 이의신청은 그동안 반려(REJECTED)로 적혔다. 심사자가 반려한 것과 구별되는 것만 CLOSED 로 바꾼다.
-- 심사자가 반려하면 언제나 처리 기록(PendingAction)이 REJECTED 로 연결된다. 자동으로 닫힌 신청은 연결된 기록이 없거나,
-- 승인이 일부만 모인 채 만료(EXPIRED)된 기록이 연결돼 있다.
-- 새 enum 값은 추가한 트랜잭션 안에서 쓸 수 없어서 앞 마이그레이션과 나누었다.
UPDATE "EligibilityRequest" r SET "status" = 'CLOSED'
WHERE r."status" = 'REJECTED' AND r."decidedAt" IS NOT NULL
  AND r."electionId" IN (SELECT "id" FROM "Election" WHERE "status" IN ('CANCELLED', 'CLOSED_UNOPENED', 'INVALIDATED'))
  AND (r."actionId" IS NULL OR EXISTS (SELECT 1 FROM "PendingAction" a WHERE a."id" = r."actionId" AND a."status" = 'EXPIRED'));
