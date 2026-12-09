#!/usr/bin/env bash
# Brings up the REAL services the status tests need, with plain `docker run`:
#   Vault (dev mode) + identity-service + credential-schema + PostgreSQL + credentials-service
# Nothing here edits a tracked file or writes a secret into the repository.
#
#   ./stack.sh build [identity|schema|credentials|base|all] [--force]
#                            docker build of the c1-* images. Default target: all.
#                            Skips an image that already exists, so changed code is NOT picked up
#                            unless you pass --force (rebuilds from the working tree).
#                              identity     -> c1-identity     (services/identity-service)
#                              schema       -> c1-schema       (services/credential-schema)
#                              credentials  -> c1-credentials  (services/credentials-service, NEW code)
#                              base         -> c1-credentials-base (OLD code from BASE_REF, upgrade test)
#                            After a rebuild, run `down` then `up`: running containers keep the old image.
#   ./stack.sh up            new code, fresh database
#   ./stack.sh up-old        OLD code (the commit before PR #386), fresh database  (upgrade test, step 1)
#   ./stack.sh upgrade       swap in the NEW code on the SAME database             (upgrade test, step 2)
#   ./stack.sh gateway       real nginx in front of the service (port 8089)
#   ./stack.sh testdb        a PostgreSQL for the jest database tests (port 55432)
#   ./stack.sh status | logs [name] | down
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../../.." && pwd)"
NET=rcw-test
BASE_REF="${BASE_REF:-69c5ec9f}"      # v2.1.1 tip: the code before PR #386 and C1
VAULT_TOKEN_DEV=c1root                # Vault DEV mode token: local testing only

IMG_IDENTITY=c1-identity
IMG_SCHEMA=c1-schema
IMG_CRED=c1-credentials
IMG_CRED_BASE=c1-credentials-base

say()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
have_image() { docker image inspect "$1" >/dev/null 2>&1; }
wait_http() { # url, label, tries
  local url="$1" label="$2" tries="${3:-90}" i
  for ((i = 0; i < tries; i++)); do
    if curl -sf -m 3 "$url" >/dev/null 2>&1; then echo "   $label is up"; return 0; fi
    sleep 2
  done
  echo "   $label did not become healthy: docker logs <container>" >&2
  return 1
}
wait_pg() { # container
  local i
  for ((i = 0; i < 40; i++)); do
    docker exec "$1" pg_isready -U postgres >/dev/null 2>&1 && return 0
    sleep 1
  done
  echo "   $1 (postgres) did not start" >&2; return 1
}

build_one() { # image, context-dir, force
  local image="$1" ctx="$2" force="${3:-}"
  if have_image "$image" && [[ "$force" != "--force" ]]; then echo "   $image already built (use --force to rebuild)"; return 0; fi
  say "building $image  (a few minutes the first time)"
  docker build -t "$image" "$ctx"
}

cmd_build() {
  local what="${1:-all}" force="${2:-}"
  [[ "$what" == "--force" ]] && { force="--force"; what=all; }
  case "$what" in
    identity)    build_one $IMG_IDENTITY "$ROOT/services/identity-service" "$force" ;;
    schema)      build_one $IMG_SCHEMA "$ROOT/services/credential-schema" "$force" ;;
    credentials) build_one $IMG_CRED "$ROOT/services/credentials-service" "$force" ;;
    base)
      if have_image $IMG_CRED_BASE && [[ "$force" != "--force" ]]; then echo "   $IMG_CRED_BASE already built"; return 0; fi
      say "building $IMG_CRED_BASE from commit $BASE_REF (the OLD code, for the upgrade test)"
      git -C "$ROOT" archive --format=tar "$BASE_REF:services/credentials-service" | docker build -t $IMG_CRED_BASE -
      ;;
    all) cmd_build identity "$force"; cmd_build schema "$force"; cmd_build credentials "$force"; cmd_build base "$force" ;;
    *) echo "unknown build target: $what" >&2; exit 2 ;;
  esac
}

infra() { # vault + identity + schema (shared by up / up-old)
  say "network and Vault (dev mode, key-value v2 engine mounted at kv/)"
  docker network create $NET >/dev/null 2>&1 || true
  docker rm -fv c1-vault >/dev/null 2>&1 || true
  docker run -d --name c1-vault --network $NET --cap-add IPC_LOCK \
    -e VAULT_DEV_ROOT_TOKEN_ID=$VAULT_TOKEN_DEV -e VAULT_DEV_LISTEN_ADDRESS=0.0.0.0:8200 \
    -p 8200:8200 vault:1.13.3 >/dev/null
  local i
  for ((i = 0; i < 40; i++)); do   # wait until Vault answers
    docker exec -e VAULT_ADDR=http://127.0.0.1:8200 c1-vault vault status >/dev/null 2>&1 && break
    sleep 1
  done
  docker exec -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=$VAULT_TOKEN_DEV c1-vault \
    vault secrets enable -path=kv kv-v2 | tail -1

  say "identity-service (DIDs, signing, JWT; keys in Vault)"
  docker rm -fv identity-service c1-id-db >/dev/null 2>&1 || true
  docker run -d --name c1-id-db --network $NET -e POSTGRES_PASSWORD=postgres postgres:15 >/dev/null
  wait_pg c1-id-db
  docker run -d --name identity-service --network $NET -p 3332:3332 \
    -e DATABASE_URL=postgres://postgres:postgres@c1-id-db:5432/postgres \
    -e VAULT_ADDR=http://c1-vault:8200 -e VAULT_TOKEN=$VAULT_TOKEN_DEV \
    -e VAULT_BASE_URL=http://c1-vault:8200/v1 -e VAULT_ROOT_PATH=http://c1-vault:8200/v1/kv \
    -e VAULT_TIMEOUT=5000 -e VAULT_PROXY=false \
    -e SIGNING_ALGORITHM=Ed25519Signature2020 -e ENABLE_AUTH=false $IMG_IDENTITY >/dev/null
  wait_http http://localhost:3332/health identity-service

  say "credential-schema"
  docker rm -fv credential-schema c1-schema-db >/dev/null 2>&1 || true
  docker run -d --name c1-schema-db --network $NET -e POSTGRES_PASSWORD=postgres postgres:12 >/dev/null
  wait_pg c1-schema-db
  docker run -d --name credential-schema --network $NET -p 3333:3333 \
    -e DATABASE_URL=postgres://postgres:postgres@c1-schema-db:5432/postgres \
    -e IDENTITY_BASE_URL=http://identity-service:3332 -e ENABLE_AUTH=false $IMG_SCHEMA >/dev/null
  wait_http http://localhost:3333/health credential-schema
}

cred_db() { # fresh credentials database
  docker rm -fv c1-cred-db >/dev/null 2>&1 || true
  docker run -d --name c1-cred-db --network $NET -e POSTGRES_PASSWORD=postgres postgres:15 >/dev/null
  wait_pg c1-cred-db
}

cred_env_common=(
  -e DATABASE_URL=postgres://postgres:postgres@c1-cred-db:5432/postgres
  -e IDENTITY_BASE_URL=http://identity-service:3332
  -e SCHEMA_BASE_URL=http://credential-schema:3333
  -e CREDENTIAL_SERVICE_BASE_URL=http://localhost:3000
  -e STATUS_LIST_ENABLED=true
)
# shorter timers than production so the outage and reconcile checks finish quickly
cred_env_new=(
  -e CREDENTIAL_SERVICE_PUBLIC_URL=http://localhost:3000
  -e STATUS_LIST_BASE_URL=http://localhost:3000/credentials/status-list
  -e STATUS_LIST_TTL=300
  -e STATUS_SYNC_INTERVAL_MS=5000
  -e STATUS_SYNC_ALERT_AFTER_MS=20000
  -e STATUS_RECONCILE_INTERVAL_MS=30000
)

start_cred() { # image, extra env...
  local image="$1"; shift
  docker rm -fv c1-credentials >/dev/null 2>&1 || true
  docker run -d --name c1-credentials --network $NET --network-alias credential -p 3000:3000 \
    "${cred_env_common[@]}" "$@" "$image" >/dev/null
  wait_http http://localhost:3000/health credentials-service
  echo "   migrations applied:"; docker logs c1-credentials 2>&1 | grep -E "Applying migration|successfully applied|No pending" | sed 's/^/     /'
}

cmd_up() {
  have_image $IMG_IDENTITY && have_image $IMG_SCHEMA && have_image $IMG_CRED || cmd_build all
  infra; cred_db
  say "credentials-service (NEW code)"
  start_cred $IMG_CRED "${cred_env_new[@]}"
  cmd_status
}

cmd_up_old() {
  have_image $IMG_IDENTITY && have_image $IMG_SCHEMA && have_image $IMG_CRED && have_image $IMG_CRED_BASE || cmd_build all
  infra; cred_db
  say "credentials-service (OLD code from $BASE_REF)"
  start_cred $IMG_CRED_BASE
  cmd_status
}

cmd_upgrade() {
  say "upgrading credentials-service to the NEW code on the SAME database"
  start_cred $IMG_CRED "${cred_env_new[@]}"
}

cmd_gateway() {
  say "gateway: real nginx using the branch's own status-list location block"
  local conf="$ROOT/services/credentials-service/test/e2e-status/.out/nginx-test.conf"
  mkdir -p "$(dirname "$conf")"
  python3 - "$ROOT/nginx/nginx.conf" "$conf" <<'PY'
import re, sys
src = open(sys.argv[1]).read()
m = re.search(r'(    location [^\n]*credentials/status-list[^\n]*\{.*?\n    \})', src, re.S)
if not m: sys.exit('location block not found in nginx.conf')
open(sys.argv[2], 'w').write('events {}\nhttp {\n  server {\n    listen 80;\n' + m.group(1) + '\n  }\n}\n')
PY
  docker rm -fv c1-nginx >/dev/null 2>&1 || true
  docker run -d --name c1-nginx --network $NET -p 8089:80 -v "$conf:/etc/nginx/nginx.conf:ro" nginx:alpine >/dev/null
  sleep 2
  docker logs c1-nginx 2>&1 | grep -iE "emerg" && { echo "nginx did not start" >&2; return 1; }
  echo "   gateway on http://localhost:8089 (only GET /credentials/status-list/* is proxied)"
}

cmd_testdb() {
  say "PostgreSQL for the jest database tests"
  docker rm -fv c1-pg >/dev/null 2>&1 || true
  docker run -d --name c1-pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=vc -p 55432:5432 postgres:15 >/dev/null
  wait_pg c1-pg
  cat <<'EOF'
   ready. Then, from services/credentials-service:
     export DATABASE_URL=postgresql://postgres:pw@localhost:55432/vc
     yarn prisma migrate deploy
     export STATUS_DB_TEST_URL=$DATABASE_URL IDENTITY_BASE_URL=http://localhost:3332 \
            SCHEMA_BASE_URL=http://localhost:3333 CREDENTIAL_SERVICE_BASE_URL=http://localhost:3000
     yarn test
EOF
}

cmd_status() {
  say "status"
  docker ps -a --format '{{.Names}}\t{{.Status}}\t{{.Ports}}' | grep -E "^(c1-|identity-service|credential-schema)" | sort || echo "nothing running"
  for u in 3332:identity-service 3333:credential-schema 3000:credentials-service; do
    printf '   %-20s ' "${u#*:}"; curl -s -m 3 -o /dev/null -w '%{http_code}\n' "http://localhost:${u%%:*}/health" || echo down
  done
}

cmd_logs() { docker logs "${1:-c1-credentials}" 2>&1 | sed 's/\x1b\[[0-9;]*m//g' | tail -${LINES_TO_SHOW:-80}; }

cmd_down() {
  say "removing test containers and the network (images are kept)"
  docker rm -fv c1-nginx c1-credentials c1-cred-db credential-schema c1-schema-db identity-service c1-id-db c1-vault c1-pg >/dev/null 2>&1 || true
  docker network rm $NET >/dev/null 2>&1 || true
  echo "   done"
}

case "${1:-}" in
  build)   shift; cmd_build "$@" ;;
  up)      cmd_up ;;
  up-old)  cmd_up_old ;;
  upgrade) cmd_upgrade ;;
  gateway) cmd_gateway ;;
  testdb)  cmd_testdb ;;
  status)  cmd_status ;;
  logs)    shift; cmd_logs "$@" ;;
  down)    cmd_down ;;
  *) sed -n '2,13p' "$0"; exit 1 ;;
esac
