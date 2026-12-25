-- 한 사람이 만들 수 있는 단체 수와, 그 한도를 늘려 달라는 요청
ALTER TABLE "User" ADD COLUMN "orgQuota" INTEGER NOT NULL DEFAULT 10;

-- CreateEnum
CREATE TYPE "QuotaRequestStatus" AS ENUM ('PENDING', 'APPROVED', 'REJECTED');

-- CreateTable
CREATE TABLE "OrgQuotaRequest" (
    "id" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "reason" TEXT NOT NULL,
    "requested" INTEGER NOT NULL,
    "status" "QuotaRequestStatus" NOT NULL DEFAULT 'PENDING',
    "granted" INTEGER,
    "note" TEXT,
    "decidedById" TEXT,
    "decidedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "OrgQuotaRequest_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OrgQuotaRequest_userId_createdAt_idx" ON "OrgQuotaRequest"("userId", "createdAt");

-- CreateIndex
CREATE INDEX "OrgQuotaRequest_status_createdAt_idx" ON "OrgQuotaRequest"("status", "createdAt");

-- 한 사람에게 대기 중인 요청은 하나뿐
CREATE UNIQUE INDEX "OrgQuotaRequest_one_pending" ON "OrgQuotaRequest"("userId") WHERE "status" = 'PENDING';
