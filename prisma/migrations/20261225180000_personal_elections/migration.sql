-- 개인 공간: 단체 없이 명부 없는 선거를 만들 때 쓰는, 사람마다 하나뿐인 자리.
-- 열과 제약만 더한다. 이미 있는 단체는 모두 personal = false 로 남아 지금과 똑같다.
ALTER TABLE "Organization" ADD COLUMN "personal" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Organization" ADD COLUMN "personalOwnerId" TEXT;

CREATE UNIQUE INDEX "Organization_personalOwnerId_key" ON "Organization"("personalOwnerId");

ALTER TABLE "Organization" ADD CONSTRAINT "Organization_personalOwnerId_fkey"
  FOREIGN KEY ("personalOwnerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- 개인 공간에는 주인이 꼭 있고, 단체에는 없다
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_personal_owner_check"
  CHECK ("personal" = ("personalOwnerId" IS NOT NULL));
-- 개인 공간은 "확인된 단체"가 될 수 없다
ALTER TABLE "Organization" ADD CONSTRAINT "Organization_personal_unverified_check"
  CHECK (NOT "personal" OR "verifiedAt" IS NULL);
