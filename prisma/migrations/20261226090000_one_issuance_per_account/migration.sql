-- 한 계정(User)은 한 선거에서 선거인 한 명의 투표권만 받는다.
-- 계정의 학번은 로그인할 때마다 ID 토큰의 값으로 바뀌므로, (선거, 학번) 유일 제약만으로는 학번이 달라진 같은 계정이
-- 여러 선거인의 투표권을 받는 것을 막지 못한다. 발급된 행(tokenIssuedAt IS NOT NULL)에 대해서만 (선거, 계정)을 유일하게 한다.
--
-- 이미 있는 자료가 이 조건을 어기면 이 마이그레이션은 실패한다. 그런 행은 한 계정이 여러 선거인의 투표권을 받은 흔적이므로
-- 지우지 말고 먼저 살펴본다:
--   SELECT "electionId", "userId", count(*) FROM "ElectorateEntry"
--   WHERE "tokenIssuedAt" IS NOT NULL AND "userId" IS NOT NULL GROUP BY 1, 2 HAVING count(*) > 1;
CREATE UNIQUE INDEX "ElectorateEntry_one_issuance_per_account" ON "ElectorateEntry"("electionId", "userId")
  WHERE "tokenIssuedAt" IS NOT NULL AND "userId" IS NOT NULL;
