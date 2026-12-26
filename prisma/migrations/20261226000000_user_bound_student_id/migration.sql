-- 계정(sub)과 학번을 묶는다: 한 번 묶인 학번은 바뀌지 않고, 한 학번은 한 계정에만 묶인다.
ALTER TABLE "User" ADD COLUMN "boundStudentId" TEXT;

-- 이미 있는 계정: 학번이 인증된 계정은 지금 학번에 묶는다.
-- 같은 학번을 가진 계정이 여럿이면 가장 먼저 만든 계정만 묶고, 나머지는 인증을 내린다(지우지 않는다).
-- 인증이 내려간 계정은 다음 로그인에서 STUDENT_ID_TAKEN 으로 거부되고, 시스템 관리자가 확인한 뒤
-- POST /v1/users/:id/student-id/reset 으로 정리한다.
UPDATE "User" u
SET "boundStudentId" = u."studentId"
WHERE u."studentIdVerified" AND u."studentId" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "User" o
    WHERE o."studentId" = u."studentId" AND o."studentIdVerified" AND o."id" <> u."id"
      AND (o."createdAt", o."id") < (u."createdAt", u."id")
  );

UPDATE "User" SET "studentIdVerified" = false
WHERE "studentIdVerified" AND "studentId" IS NOT NULL AND "boundStudentId" IS NULL;

CREATE UNIQUE INDEX "User_boundStudentId_key" ON "User"("boundStudentId");
