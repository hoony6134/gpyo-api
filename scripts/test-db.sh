#!/usr/bin/env bash
# 시험용 PostgreSQL 을 별도 데이터 디렉터리와 포트로 띄운다. (기본 포트 54331)
# root 로는 postgres 를 실행할 수 없으므로 root 이면 postgres 계정으로 실행한다.
set -euo pipefail

PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"
PORT="${GPYO_TEST_DB_PORT:-54331}"
DIR="${GPYO_TEST_DB_DIR:-${TMPDIR:-/tmp}/gpyo-api-testdb}"

run() {
  if [ "$(id -u)" = "0" ]; then su postgres -c "$1"; else bash -c "$1"; fi
}

case "${1:-}" in
  start)
    if [ ! -f "$DIR/PG_VERSION" ]; then
      mkdir -p "$DIR"
      if [ "$(id -u)" = "0" ]; then chown postgres "$DIR"; fi
      run "$PGBIN/initdb -D '$DIR' -U postgres -A trust -E UTF8 --locale=C >/dev/null"
    fi
    run "$PGBIN/pg_ctl -D '$DIR' -o '-p $PORT -c listen_addresses=127.0.0.1 -c unix_socket_directories=$DIR' -l '$DIR/log' -w start"
    run "$PGBIN/psql -h 127.0.0.1 -p $PORT -U postgres -tc \"select 1 from pg_database where datname='gpyo_api_test'\" | grep -q 1 || $PGBIN/createdb -h 127.0.0.1 -p $PORT -U postgres gpyo_api_test"
    echo "DATABASE_URL=postgresql://postgres@127.0.0.1:$PORT/gpyo_api_test"
    ;;
  stop)
    run "$PGBIN/pg_ctl -D '$DIR' -m fast stop"
    ;;
  *)
    echo "usage: $0 start|stop" >&2
    exit 1
    ;;
esac
