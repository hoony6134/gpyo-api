-- 개표 위원의 키 보관소: 계정마다 잠금 수단의 공개 정보, 위원 자리마다 암호화한 비밀키.
-- 새 표만 만든다. 기존 표와 행은 건드리지 않는다.

-- CreateTable
CREATE TABLE "KeyVault" (
    "userId" TEXT NOT NULL,
    "passkeyCredentialId" TEXT,
    "passkeyPrfSalt" TEXT,
    "passkeyGen" INTEGER NOT NULL DEFAULT 0,
    "passkeySetAt" TIMESTAMP(3),
    "phrasePublicKey" TEXT NOT NULL,
    "phraseTag" TEXT,
    "phraseGen" INTEGER NOT NULL DEFAULT 1,
    "phraseSetAt" TIMESTAMP(3) NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "KeyVault_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "TrusteeKeyEscrow" (
    "id" TEXT NOT NULL,
    "trusteeId" TEXT NOT NULL,
    "userId" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "publicKey" TEXT NOT NULL,
    "passkeyWrap" JSONB,
    "phraseWrap" JSONB NOT NULL,
    "passkeyVerifiedAt" TIMESTAMP(3),
    "phraseVerifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TrusteeKeyEscrow_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "TrusteeKeyEscrow_trusteeId_publicKey_key" ON "TrusteeKeyEscrow"("trusteeId", "publicKey");

-- CreateIndex
CREATE INDEX "TrusteeKeyEscrow_userId_idx" ON "TrusteeKeyEscrow"("userId");

-- CreateIndex
CREATE INDEX "TrusteeKeyEscrow_electionId_idx" ON "TrusteeKeyEscrow"("electionId");

-- AddForeignKey
ALTER TABLE "KeyVault" ADD CONSTRAINT "KeyVault_userId_fkey" FOREIGN KEY ("userId") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TrusteeKeyEscrow" ADD CONSTRAINT "TrusteeKeyEscrow_trusteeId_fkey" FOREIGN KEY ("trusteeId") REFERENCES "Trustee"("id") ON DELETE CASCADE ON UPDATE CASCADE;
