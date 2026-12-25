-- 순위 선택 문항의 설정(순위 수, 기권 허용, 과반의 분모, 동률 처리). 다른 유형의 문항에서는 NULL.
ALTER TABLE "Contest" ADD COLUMN "ranked" JSONB;

-- 개표 요청이 한 번에 끝나지 않을 때 이어서 하기 위한 중간 상태. 개표가 끝나면 지운다.
CREATE TABLE "TallyProgress" (
    "electionId" TEXT NOT NULL,
    "entries" INTEGER NOT NULL,
    "headHash" TEXT NOT NULL,
    "verified" INTEGER NOT NULL,
    "digest" TEXT NOT NULL,
    "aggregate" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "TallyProgress_pkey" PRIMARY KEY ("electionId")
);
