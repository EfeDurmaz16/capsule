#!/usr/bin/env bash
# Requires Docker, curl and openssl. All credentials and resources are disposable.
set -euo pipefail
cd "$(dirname "$0")"
scope="capsule-preview-test-$(date +%s)-$$"
certs="$(mktemp -d)"
cleanup() {
  docker rm -f "$scope-app" "$scope-db" >/dev/null 2>&1 || true
  docker network rm "$scope" >/dev/null 2>&1 || true
  docker image rm "$scope" >/dev/null 2>&1 || true
  rm -rf "$certs"
}
trap cleanup EXIT
docker build -t "$scope" .
docker network create "$scope" >/dev/null

# Only the exact 'db' hostname is present in this self-signed certificate.
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -keyout "$certs/key.pem" -out "$certs/db.pem" \
  -config <(printf '%s\n' '[req]' 'distinguished_name=dn' 'prompt=no' 'x509_extensions=ext' '[dn]' 'CN=db' '[ext]' 'subjectAltName=DNS:db' 'basicConstraints=critical,CA:TRUE') 2>/dev/null
docker create --name "$scope-db" --network "$scope" --network-alias db --network-alias wrong-host \
  -e POSTGRES_PASSWORD=local-smoke --entrypoint sh postgres:16-alpine -ec '
    chown postgres:postgres /tmp/key.pem
    chmod 600 /tmp/key.pem
    exec docker-entrypoint.sh postgres -c neon.branch_id=br-smoke -c ssl=on -c ssl_cert_file=/tmp/db.pem -c ssl_key_file=/tmp/key.pem
  ' >/dev/null
docker cp "$certs/key.pem" "$scope-db:/tmp/key.pem"
docker cp "$certs/db.pem" "$scope-db:/tmp/db.pem"
docker start "$scope-db" >/dev/null

start_app() {
  docker rm -f "$scope-app" >/dev/null 2>&1 || true
  docker run -d --name "$scope-app" --network "$scope" -p 127.0.0.1::8080 \
    -e K_REVISION=preview-smoke-00001 -v "$certs/db.pem:/tmp/db.pem:ro" "$@" "$scope" >/dev/null
  url="http://$(docker port "$scope-app" 8080/tcp)/healthz"
  curl --retry 6 --retry-delay 1 --retry-all-errors --max-time 5 --silent --output /dev/null "${url%/healthz}/"
}
expect_ok() {
  local response
  response="$(curl --retry 30 --retry-delay 1 --retry-connrefused --max-time 5 --silent --show-error --fail "$url")"
  [[ "$response" == '{"database":"ok","branchId":"br-smoke","revision":"preview-smoke-00001"}' ]]
}
expect_unavailable() {
  local response
  response="$(curl --max-time 10 --silent --show-error --write-out '%{http_code}' "$url")"
  [[ "$response" == '{"database":"unavailable"}503' ]]
}

uri='postgres://postgres:local-smoke@db:5432/postgres?sslmode=disable'
start_app -e DATABASE_URL="$uri"
expect_ok
components=(-e PGDATABASE=postgres -e PGUSER=postgres -e PGPASSWORD=local-smoke)
start_app "${components[@]}" -e PGHOST=db -e NODE_EXTRA_CA_CERTS=/tmp/db.pem -e EXPECTED_NEON_BRANCH_ID=br-smoke
expect_ok
start_app "${components[@]}" -e PGHOST=wrong-host -e NODE_EXTRA_CA_CERTS=/tmp/db.pem
expect_unavailable
start_app "${components[@]}" -e PGHOST=db
expect_unavailable
start_app -e DATABASE_URL="$uri" -e EXPECTED_NEON_BRANCH_ID=br-different
expect_unavailable
start_app -e DATABASE_URL="$uri" -e PGUSER=other
expect_unavailable
start_app -e DATABASE_URL="$uri"
docker stop -t 2 "$scope-db" >/dev/null
expect_unavailable
echo "Verified SQL branch and revision, TLS trust and hostname, conflicting configuration and database failure."
