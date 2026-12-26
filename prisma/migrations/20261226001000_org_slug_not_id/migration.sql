-- 단체의 주소 이름(slug)은 단체 id 와 같은 모양(c 로 시작하는 소문자·숫자 25자)일 수 없다.
-- 단체는 id 로도 slug 로도 가리킬 수 있으므로, slug 가 다른 단체의 id 와 같으면 그 id 로 부른 요청이 엉뚱한 단체로 간다.

-- 이미 그런 slug 가 있으면 서버가 정하는 형식(org-xxxxxxxxxx)으로 바꾼다. 원래 slug 는 감사 로그의 org.create 에 남아 있다.
-- 다른 단체의 id 를 slug 로 가졌던 단체는 확인 표시도 뗀다: 그 id 로 부른 "확인" 요청이 이 단체에 붙었을 수 있다.
UPDATE "Organization" SET "verifiedAt" = NULL, "verifiedById" = NULL
WHERE "slug" IN (SELECT "id" FROM "Organization");

UPDATE "Organization" SET "slug" = 'org-' || substr(md5("id" || random()::text), 1, 10)
WHERE "slug" ~ '^c[a-z0-9]{24}$' OR "slug" IN (SELECT "id" FROM "Organization");

ALTER TABLE "Organization" ADD CONSTRAINT "Organization_slug_not_id_check" CHECK ("slug" !~ '^c[a-z0-9]{24}$');
