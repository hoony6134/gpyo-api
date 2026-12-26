-- 마감 공고에 이 서비스가 발급한 투표권 수를 함께 적고, 투표 중에 투표함에서 읽은 게시판의 (기록 수, 마지막 체인 해시)를 남긴다.
-- 열과 표만 더한다. 이미 적은 공고의 closingIssued 는 NULL 로 남는다.
ALTER TABLE "Election" ADD COLUMN "closingIssued" INTEGER;

CREATE TABLE "BoardObservation" (
    "id" TEXT NOT NULL,
    "electionId" TEXT NOT NULL,
    "entries" INTEGER NOT NULL,
    "head" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "BoardObservation_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "BoardObservation_electionId_entries_key" ON "BoardObservation"("electionId", "entries");
