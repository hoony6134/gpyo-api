-- 선거의 공개 범위. 형과 열만 더한다: 이미 있는 선거는 모두 PUBLIC(주소를 아는 누구나)으로 남아 지금과 똑같이 보인다.
CREATE TYPE "ElectionVisibility" AS ENUM ('PUBLIC', 'MEMBERS', 'ELECTORATE');

ALTER TABLE "Election" ADD COLUMN "visibility" "ElectionVisibility" NOT NULL DEFAULT 'PUBLIC';
