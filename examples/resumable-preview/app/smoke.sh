#!/usr/bin/env bash
# Exercise the OCI image against an isolated PostgreSQL instance. Requires Docker and curl.
set -euo pipefail
cd "$(dirname "$0")"
scope="capsule-preview-test-$(date +%s)-$$"
cleanup() {
  docker rm -f "$scope-app" "$scope-db" >/dev/null 2>&1 || true
  docker network rm "$scope" >/dev/null 2>&1 || true
  docker image rm "$scope" >/dev/null 2>&1 || true
}
trap cleanup EXIT
docker build -t "$scope" .
docker network create "$scope" >/dev/null
# The database has no published ports. This password exists only for the disposable local test.
docker run -d --name "$scope-db" --network "$scope" --network-alias db \
  -e POSTGRES_PASSWORD=local-smoke postgres:16-alpine \
  -c neon.branch_id=br-smoke >/dev/null
docker run -d --name "$scope-app" --network "$scope" -p 127.0.0.1::8080 \
  -e K_REVISION=preview-smoke-00001 -e DATABASE_URL=postgres://postgres:local-smoke@db:5432/postgres \
  "$scope" >/dev/null
url="http://$(docker port "$scope-app" 8080/tcp)/healthz"
response="$(curl --retry 30 --retry-delay 1 --retry-connrefused --max-time 5 --silent --show-error --fail "$url")"
[[ "$response" == '{"database":"ok","branchId":"br-smoke","revision":"preview-smoke-00001"}' ]]
docker stop -t 2 "$scope-db" >/dev/null
response="$(curl --silent --show-error --max-time 10 --write-out '%{http_code}' "$url")"
[[ "$response" == '{"database":"unavailable"}503' ]]
echo "Verified SQL branch identity, revision and database failure."
