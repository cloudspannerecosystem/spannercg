#!/usr/bin/env bash
# Copyright 2026 Google LLC
#
# Use of this source code is governed by an MIT-style
# license that can be found in the LICENSE file or at
# https://opensource.org/licenses/MIT.

# Start throwaway PostgreSQL (and optionally PgBouncer in transaction-pooling
# mode) for the *-pg.test.ts suites. Works in CI and locally.
#
#   scripts/ci/pg-start.sh <pg-major> <direct|pgbouncer>
#
# Prints two lines: the direct-to-PostgreSQL URL (export as SPANNERCG_PG_TEST_DIRECT_URL, for suites that
# log in as other roles, which PgBouncer here cannot authenticate) and, last, the URL to export as
# SPANNERCG_PG_TEST_URL (the PgBouncer one in pgbouncer mode).
# Containers bind to 127.0.0.1 only. Stop with: docker rm -f cgci-pg cgci-bouncer

set -euo pipefail

PG_MAJOR="${1:?Usage: scripts/ci/pg-start.sh <pg-major> <direct|pgbouncer>}"
MODE="${2:-direct}"
PASS="${SPANNERCG_PG_TEST_PASSWORD:-cgci-$(date +%s)}"
PG_PORT="${SPANNERCG_PG_TEST_PORT:-55432}"
BOUNCER_PORT="${SPANNERCG_PG_BOUNCER_PORT:-56432}"

docker rm -f cgci-pg cgci-bouncer >/dev/null 2>&1 || true
docker network create cgci-net >/dev/null 2>&1 || true

docker run -d --name cgci-pg --network cgci-net -p "127.0.0.1:${PG_PORT}:5432" \
  -e POSTGRES_PASSWORD="${PASS}" "postgres:${PG_MAJOR}" \
  -c max_connections=200 >/dev/null

for _ in $(seq 1 60); do
  if docker exec cgci-pg pg_isready -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
docker exec cgci-pg pg_isready -U postgres >/dev/null

PORT="${PG_PORT}"
if [ "${MODE}" = "pgbouncer" ]; then
  docker run -d --name cgci-bouncer --network cgci-net -p "127.0.0.1:${BOUNCER_PORT}:5432" \
    -e DB_HOST=cgci-pg -e DB_USER=postgres -e DB_PASSWORD="${PASS}" \
    -e POOL_MODE=transaction -e AUTH_TYPE=scram-sha-256 \
    -e MAX_CLIENT_CONN=200 -e DEFAULT_POOL_SIZE=4 -e ADMIN_USERS=postgres \
    edoburu/pgbouncer >/dev/null
  PORT="${BOUNCER_PORT}"
  for _ in $(seq 1 30); do
    if docker exec -e PGPASSWORD="${PASS}" cgci-pg psql -h cgci-bouncer -U postgres -d postgres -c 'select 1' >/dev/null 2>&1; then break; fi
    sleep 1
  done
fi

echo "postgres://postgres:${PASS}@127.0.0.1:${PG_PORT}/postgres?sslmode=disable"
echo "postgres://postgres:${PASS}@127.0.0.1:${PORT}/postgres?sslmode=disable"
