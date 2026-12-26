-- 응답을 받지 못한 유권자가 같은 가린 값으로 다시 요청하면 같은 서명을 돌려준다(멱등 발급).
-- 그 확인에 쓰는, 발급할 때 받은 가린 값의 SHA-256. 열만 더한다: 이미 발급한 행은 NULL 로 남아 지금처럼 다시 받을 수 없다.
ALTER TABLE "ElectorateEntry" ADD COLUMN "blindedHash" TEXT;
