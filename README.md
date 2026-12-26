# gpyo-api

전자투표시스템(GIST 학부)의 **인증·명부·선거·권한·투표권 발급** 서비스입니다. NestJS + Prisma(PostgreSQL), Node 22.

- 로그인(인포팀 계정 OIDC ID 토큰 검증 → 세션 JWT), 권한(RBAC + ACL), 명단 올리기와 버전 관리, 선거 초안·확정·종료·개표 결과 저장·공표, 투표율, 감사 로그를 맡습니다.
- 비밀투표의 투표권은 은닉 서명으로 발급합니다. 이 서비스는 가려진 값에만 서명하고, 가려진 값도 서명도 저장하지 않습니다. **이 DB에는 "누가 투표권을 받았는지"까지만 있고 표의 내용은 없습니다.** 표는 다른 저장소·다른 DB인 [gpyo-box](https://github.com/hoony6134/gpyo-box)에만 있습니다.
- 표를 열 수 있는 키는 이 서비스에 없습니다. 개표는 투표함의 공개 게시판을 받아 `gpyo-crypto` 의 `verifyBoard` 와 같은 확인(투표권 서명, 표의 증명, 체인, 복호화 증명, 득표)을 전부 다시 한 뒤 결과만 저장합니다. 표가 많으면 이 확인이 한 요청에 끝나지 않으므로, 어디까지 했는지 저장해 두고 다음 요청에서 이어서 합니다(`src/elections/board-check.ts`).
- 문항 유형은 하나 고르기(`SINGLE`), 찬반(`YES_NO`), 순위 선택(`RANKED`)입니다. 순위 선택은 후보 3명 이상에서 1·2순위를 받고, 조합별 표 수에서 탈락·이양을 계산해 결과에 싣습니다(`src/elections/ranked.ts`).
- 암호 규약은 [gpyo-crypto/PROTOCOL.md](https://github.com/hoony6134/gpyo-crypto/blob/main/PROTOCOL.md) 입니다. 암호 코드는 여기서 다시 구현하지 않고 `gpyo-crypto` 를 그대로 씁니다.

운영 주소는 `https://api.vote.gist-house.org/v1` 입니다(`https://gpyo-api.vercel.app/v1` 도 같은 서비스입니다).

## 실행

`gpyo-crypto` 는 깃 주소(커밋 고정)로 받습니다. 따로 빌드할 필요가 없습니다.

```sh
npm ci
cp .env.example .env               # 값을 채운다 (아래 표)
npm run db:migrate                 # prisma migrate deploy (.env 를 읽는다)
npm run build
node --env-file=.env dist/main.js  # http://localhost:3001/v1
```

OpenAPI 문서는 `GET /v1/docs-json` 입니다(웹 앱이 이 문서로 타입을 만듭니다).

## 환경 변수

| 이름 | 설명 |
|---|---|
| `DATABASE_URL` | 이 서비스 전용 PostgreSQL. 운영에서는 표의 소유자가 아닌 실행용 역할로 접속합니다(아래 "DB 역할 나누기") |
| `MIGRATE_DATABASE_URL` | 마이그레이션(`npm run db:migrate`, `vercel-build`)만 쓰는 접속 주소: 표의 소유자 역할. 없으면 `DATABASE_URL` 을 씁니다 |
| `PORT` | 기본 3001 |
| `WEB_ORIGIN` | CORS 로 허용할 출처(gpyo-web). 쉼표로 여러 개 |
| `AUTH_MODE` | `oidc`(기본) 또는 `dev`. `dev` 일 때만 `POST /v1/auth/dev-login` 이 열립니다(아무나 아무 학번으로 로그인). `NODE_ENV=production` 이나 `VERCEL_ENV=production` 에서는 `dev` 로 시작하지 않습니다 |
| `OIDC_ISSUER`, `OIDC_AUDIENCE`, `OIDC_JWKS_URL` | 인포팀 계정의 발급자, 클라이언트 id, JWKS 주소 |
| `OIDC_MAX_TOKEN_AGE_SEC` | ID 토큰이 발급된 뒤 이 시간(초) 안에 온 것만 받습니다. 기본 600. `exp`·`iat` 가 없는 토큰은 받지 않습니다 |
| `OIDC_STUDENT_ID_CLAIM`, `OIDC_STUDENT_ID_VERIFIED_CLAIM`, `OIDC_NAME_CLAIM`, `OIDC_EMAIL_CLAIM` | ID 토큰의 클레임 이름. 기본 `student_id`, `is_student_id_verified`, `name`, `email` |
| `OIDC_EMAIL_DOMAINS` | 이메일 클레임이 속해야 하는 학생 메일 도메인(쉼표로 여러 개). 기본 `gm.gist.ac.kr`. 주소 전체를 엄격한 형식으로 확인합니다. `*` 이면 확인하지 않습니다 |
| `SESSION_SECRET` | 세션 JWT(HS256) 서명 비밀값, 32자 이상 |
| `SESSION_TTL_MIN` | 세션 유효 시간(분). 기본 720 |
| `SYSTEM_ADMIN_SUBS` | 처음 로그인할 때 시스템 관리자가 되는 OIDC `sub` (쉼표로 구분) |
| `UNDERGRAD_REGEX` | 학부생 학번 형식. 기본 `^20\d{2}5\d{3}$` |
| `ROSTER_EMAIL_STRICT` | 선거인 명부의 메일과 로그인한 계정의 메일을 견줄지. `off`(기본): 견주지 않음 / `match`: 명부에 메일이 적힌 선거인은 계정의 메일이 같아야 투표권을 받음 / `require`: 명부에 메일이 없는 선거인도 받지 않음(메일 열이 없는 명단으로는 아무도 투표할 수 없습니다) |
| `ISSUER_KEK` | 선거별 RSA 발급 키의 비밀값을 감싸는 AES-256-GCM 키. 16진 64자 |
| `BOX_URL`, `BOX_PUBLIC_URL` | 투표함 주소(이 서비스가 부르는 주소 / 브라우저에 알려 주는 주소) |
| `BOX_SIGNING_KEY` | 투표함 내부 호출 서명용 Ed25519 비밀키. 16진 64자. `npm run box-key` 로 키 쌍을 만들고 공개키를 gpyo-box 의 `API_VERIFY_KEY` 에 넣습니다 |
| `BOX_ID` | 투표함의 식별자. gpyo-box 의 `BOX_ID` 와 같은 값. 넣으면 내부 호출에 받는 곳·시각·순번까지 서명해 재전송을 막습니다(v2). 비우면 예전 형식입니다 |
| `TALLY_BUDGET_MS` | 개표 요청 한 번이 게시판 검증에 쓰는 시간(ms). 기본 25000. 넘으면 진행 상황을 저장하고 202 를 돌려주며, 다시 요청하면 이어서 합니다 |

인포팀 계정의 실제 발급자·클레임 이름은 클라이언트 등록 때 확인해 채워야 합니다. 지금까지는 로컬에서 만든 JWKS 로만 시험했습니다.

### DB 역할 나누기

감사 로그의 수정·삭제·비우기(TRUNCATE)는 DB 트리거가 막지만, 표의 소유자는 트리거를 끄거나 지울 수 있습니다. 서비스가 소유자 역할로 접속하면 트리거는 실수를 막는 장치일 뿐입니다. 그래서 운영에서는 역할을 둘로 나눕니다.

- 소유자 역할: 마이그레이션만 돌립니다(`MIGRATE_DATABASE_URL`).
- 실행용 역할: 서비스가 접속합니다(`DATABASE_URL`). 마이그레이션이 만드는 권한 묶음 `gpyo_runtime`(모든 표의 읽기·쓰기, 감사 로그는 읽기·덧붙이기만, TRUNCATE·TRIGGER·DDL 없음)을 물려받습니다.

```sql
-- 한 번만, DB 관리자 권한으로
CREATE ROLE gpyo_app LOGIN PASSWORD '…' IN ROLE gpyo_runtime;
```

`GET /v1/audit/verify` 의 `dbRoleCanRewrite` 가 `false` 이면 나뉜 것입니다. 역할을 만들 권한이 없는 DB 에서는 마이그레이션이 이 부분을 건너뛰므로, DB 관리자가 `gpyo_runtime` 을 만들고 `prisma/migrations/20261226002000_audit_log_guard/migration.sql` 의 GRANT 를 직접 실행해야 합니다.

역할을 나누어도 **소유자 역할을 가진 사람(DB 운영자)은 로그를 다시 쓸 수 있습니다.** 해시 체인은 키가 없는 SHA-256 이라 전부 다시 계산해 넣으면 `ok` 가 나옵니다. 이것은 DB 밖에 적어 둔 고정점으로만 알 수 있습니다: `GET /v1/audit/verify` 의 `count` 와 `headHash` 를 선거 확정·종료·개표 때마다(그리고 주기적으로) 서비스 밖에 남겨 두고, 나중에 `?anchorCount=…&anchorHash=…` 로 보내 `anchor` 가 `MATCH` 인지 봅니다. 고정점 뒤에 붙은 행은 이 확인으로 보호되지 않습니다.

## 시험

실제 PostgreSQL 에 HTTP 로 요청하는 e2e 시험입니다. 투표함만 프로세스 안의 가짜로 바꿉니다.

```sh
npm run db:test:start   # PostgreSQL 16 을 127.0.0.1:54331 에 띄운다 (데이터는 $TMPDIR/gpyo-api-testdb)
npm test                # 빌드 → 마이그레이션 → node --test
npm run db:test:stop
npm run typecheck && npm run lint
```

다른 DB 를 쓰려면 `DATABASE_URL` 을 주면 됩니다. **시험은 그 DB 의 모든 표를 비웁니다.**

## 구조

```
prisma/           스키마와 마이그레이션 (감사 로그 수정·삭제·비우기를 막는 트리거, 실행용 권한 묶음 포함)
src/auth          OIDC ID 토큰 검증, 세션 JWT, 문지기(AccessGuard: 세션 → 공개 범위 → 권한)
src/rbac          역할·권한, 조직·권한 부여·감사 로그 조회
src/rosters       명단 파일 읽기(csv UTF-8/CP949, xls, xlsx)·검증·버전
src/elections     초안, 개표 위원 키(전원 방식과 문턱 방식의 키 절차), 확정, 투표권 발급, 투표율, 개표 결과, 공표
src/box           투표함 호출(Ed25519 서명)
src/audit         해시로 이어진 감사 로그
api/index.ts      Vercel 함수 진입점
```

지켜야 할 것 몇 가지:

- **투표권 발급은 한 사람에게 한 번.** `tokenIssuedAt IS NULL` 조건의 UPDATE 한 번으로 확인과 기록을 함께 합니다. 응답을 받지 못한 경우의 재발급 절차는 아직 없습니다.
- **발급 키.** 선거를 확정할 때 RSA-2048 키를 만들고, 비밀 지수는 `ISSUER_KEK` 로 암호화해 `IssuerKey` 표에 둡니다(AAD = 선거 id).
- **감사 로그.** 관리 행위와 거부된 시도를 모두 적습니다. 각 행은 앞 행의 해시를 포함하고(`GET /v1/audit/verify` 로 전체를 다시 계산하고, 밖에 적어 둔 고정점과 견줄 수 있습니다), 학번·이름 대신 내부 id 만 적습니다. 투표권 발급은 "이 선거에서 한 건"만 적습니다.
- **사용자 찾기.** `GET /v1/users` 는 권한을 주거나 선거를 고칠 수 있는 사람만 쓰고, 답에는 내부 id·이름과 찾을 때 넣은 값(학번 또는 메일)만 있습니다. 한 사람이 한 시간에 300번까지, 확인된 단체나 시스템 범위의 권한이 없으면 30번까지 찾을 수 있고 넘으면 429 `TOO_MANY_LOOKUPS` 입니다.
- **볼 수 없는 선거.** 선거를 쿼리나 본문으로 가리키는 경로(`GET /v1/audit?electionId=`, `GET·POST /v1/grants`)도 공개 범위를 먼저 봅니다: 볼 수 없는 선거에는 없는 선거와 같은 404 로 답합니다.
- **상태.** DB 에는 `DRAFT / FROZEN / TALLIED / PUBLISHED` 만 저장하고 `OPEN / CLOSED` 는 시각으로 정합니다.

## API.md 에 더하거나 다르게 한 것

- 더한 경로: `POST/GET /orgs`, `POST/GET /grants`, `DELETE /grants/:id`, `GET /users?studentId=`, `GET /orgs/:org/groups`, `GET /groups/:id/versions`, `GET /audit/verify`, `GET /docs-json`. 조직과 권한을 줄 방법이 규약에 없어서 넣었습니다.
- `GET /elections/:id` 의 `election` 은 확정 전에는 `null` 입니다. `me` 에 `trustee: { index, keySubmitted }` 와 `permissions` 를 더했습니다. 초안의 설정은 `GET /elections/:id/admin` 에 있습니다.
- `POST /groups/:id/versions` 응답에 `versionId`, `changes`, 거부 행의 `message` 를 더했고 `?dryRun=true` 로 미리 볼 수 있습니다. 같은 학번이 두 번 나오면 처음 것만 받습니다.
- `GET /elections/:id/admin` 은 어느 위원이 복호화를 냈는지 알려 주지 못합니다(투표함만 압니다). 투표함의 표 수와 상태만 전합니다.
- 투표율: 갱신 주기가 "마감 후에만"(-1)이면 마감 전에는 `pct`, `quorumMet`, `updatedAt` 이 `null` 입니다. 선거인 30명 미만인 선거도 마감 전에는 같습니다(인원수를 빼도 비율만으로 인원수가 드러납니다). 선거인 30명 미만이고 투표율을 공개하는 선거는 실시간(0)으로 확정할 수 없고, 확정한 뒤 명부를 고쳐 30명 아래가 되면 "마감 후에만"으로 바뀝니다.
- 문항 유형은 하나 고르기(`SINGLE`)와 찬반(`YES_NO`)만 됩니다. 기권은 선택지로 넣습니다.
- 문턱 방식의 개표 위원 키(실험 기능): 선거의 `keyMode`(`ALL` 기본, `THRESHOLD`)와 `keyThreshold`, 키 절차 `GET/POST /elections/:id/keygen`, `POST /elections/:id/keygen/restart`, 마감 공고 `GET /elections/:id/closing`. 키 절차의 기록은 초안 단계에서 이 서비스가 `Election.keygen` 에 받아 두고(위원이 누구이고 몇 번인지 아는 곳이 여기입니다), 확정할 때 끝난 기록을 `ElectionJson.keygen` 으로 투표함에 등록합니다. 기록의 확인은 모두 gpyo-crypto 의 `dkgAccept` 가 하고, 선거 행을 잠근 트랜잭션 안에서 읽고 씁니다. 서버가 할 수 있는 일과 위원이 확인해야 하는 것은 gpyo-crypto 의 PROTOCOL.md 10절에 있습니다.
- 공개 범위: 선거의 `visibility`(`PUBLIC` 기본, `MEMBERS`, `ELECTORATE`)와 `PUT /elections/:id/visibility`. 선거 하나를 가리키는 모든 경로(`/elections/:id…`)는 문지기(`src/auth/access.guard.ts`)에서 권한보다 먼저 공개 범위(`src/elections/visibility.ts`)를 지납니다. 볼 수 없는 선거는 없는 선거와 똑같은 404 로, 로그인하면 볼 수 있는 선거는 401 로 답합니다. 투표함의 공개 게시판은 이 서비스 밖에 있어 막지 못합니다. 투표함 주소와 선거 정의를 공개 범위 밖의 사람에게 주지 않을 뿐입니다.
- 단체 없이 만드는 투표: `POST /me/elections`. 명부 없는 선거(`electorateMode: "OPEN"`)만 됩니다. 선거는 만든 사람의 개인 공간(`Organization.personal`, 사람마다 하나)에 담깁니다. 개인 공간은 단체가 아닙니다: `RbacService.findOrg` 가 없는 단체로 답하고, `GET /orgs` 와 단체 수 한도, `GET /me` 의 `grants` 에서 빠지며, 선거의 `org` 에는 만든 사람의 이름이 나갑니다. 단체를 목록으로 내거나 세는 코드를 새로 쓸 때는 `personal: false` 로 거르세요.
- 다자 승인을 거는 행위는 `src/elections/status.ts` 의 `APPROVAL_KINDS` 에 있고, 조건 확인과 실행은 `src/elections/lifecycle.service.ts` 한곳에서 합니다. 확정(`FREEZE`)과 개표 기준 미달 강제 개표(`FORCE_TALLY`)도 같은 길을 지납니다. 확정 승인을 기다리는 초안이 바뀌면 그 요청은 만료됩니다(`src/elections/freeze-request.ts`). 초안에 새 설정을 더할 때 이 함수를 함께 부르세요.
- 증빙 첨부와 투표권 재발급은 스키마만 있습니다.

## 배포 (Vercel)

`main` 에 푸시하면 Vercel 이 배포합니다. 빌드할 때 `prisma migrate deploy` 로 스키마를 적용합니다. 확정 요청은 수 초가 걸릴 수 있습니다(RSA 키 생성). 개표 요청은 게시판 전체를 검증하는데, 한 번에 `TALLY_BUDGET_MS`(기본 25초)까지만 쓰고 끝나지 않으면 202 를 돌려주므로 함수의 실행 시간 상한(`vercel.json` 의 `maxDuration` 60초)을 넘지 않습니다.

## 라이선스

AGPL-3.0-only
