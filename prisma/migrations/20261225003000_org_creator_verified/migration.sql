-- 단체를 만든 사람과 "확인된 단체" 표시
ALTER TABLE "Organization" ADD COLUMN "createdById" TEXT,
ADD COLUMN "verifiedAt" TIMESTAMP(3),
ADD COLUMN "verifiedById" TEXT;

-- CreateIndex
CREATE INDEX "Organization_createdById_idx" ON "Organization"("createdById");
