-- 감사 로그 보호를 한 겹 더한다.
--
-- 1) TRUNCATE 도 막는다. 행 단위 트리거(AuditLog_append_only)는 TRUNCATE 를 지나지 않는다.
CREATE TRIGGER "AuditLog_no_truncate"
  BEFORE TRUNCATE ON "AuditLog"
  FOR EACH STATEMENT EXECUTE FUNCTION "audit_log_append_only"();

-- 2) 실행용 권한 묶음 "gpyo_runtime" (로그인할 수 없는 역할).
--    표의 소유자(마이그레이션을 돌리는 역할)는 트리거를 끄거나 지울 수 있으므로, 서비스는 소유자가 아닌 역할로 접속해야
--    트리거가 실제 보호가 된다. 이 묶음에는 서비스가 쓰는 권한만 준다: 모든 표의 읽기·쓰기, 감사 로그는 읽기·덧붙이기만.
--    TRUNCATE, TRIGGER, REFERENCES 와 DDL 은 주지 않는다.
--    운영자는 한 번만  CREATE ROLE gpyo_app LOGIN PASSWORD '…' IN ROLE "gpyo_runtime";  을 실행하고
--    DATABASE_URL 을 그 역할로, MIGRATE_DATABASE_URL 을 소유자 역할로 둔다 (README 참고).
--    역할을 만들 권한(CREATEROLE)이 없는 DB 에서는 건너뛴다: 그때는 DB 관리자가 역할을 만든 뒤 아래 GRANT 를 직접 실행한다.
DO $$
DECLARE
  s text := current_schema();
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gpyo_runtime') THEN
    BEGIN
      CREATE ROLE "gpyo_runtime" NOLOGIN;
    EXCEPTION
      WHEN insufficient_privilege THEN
        RAISE NOTICE 'gpyo_runtime 역할을 만들 권한이 없어 실행용 권한 묶음을 건너뜁니다';
        RETURN;
      WHEN duplicate_object THEN
        NULL; -- 같은 클러스터의 다른 DB 가 방금 만들었다
    END;
  END IF;

  EXECUTE format('GRANT USAGE ON SCHEMA %I TO "gpyo_runtime"', s);
  EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO "gpyo_runtime"', s);
  EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO "gpyo_runtime"', s);
  -- 앞으로의 마이그레이션이 만드는 표와 순번에도 같은 권한을 준다
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO "gpyo_runtime"', s);
  EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO "gpyo_runtime"', s);

  -- 감사 로그: 읽기와 덧붙이기만
  REVOKE ALL ON "AuditLog" FROM "gpyo_runtime";
  GRANT SELECT, INSERT ON "AuditLog" TO "gpyo_runtime";
  -- 마이그레이션 기록은 서비스가 볼 일이 없다
  IF to_regclass('"_prisma_migrations"') IS NOT NULL THEN
    REVOKE ALL ON "_prisma_migrations" FROM "gpyo_runtime";
  END IF;
EXCEPTION
  WHEN insufficient_privilege THEN
    RAISE NOTICE 'gpyo_runtime 에 권한을 줄 수 없어 건너뜁니다 (DB 관리자가 직접 실행해야 합니다)';
END $$;
