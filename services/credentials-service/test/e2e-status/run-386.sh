#!/usr/bin/env bash
# PR #386 only: SD-JWT status.status_list, IETF token endpoint, CREDENTIAL_SERVICE_PUBLIC_URL, gateway.
#   ./run-386.sh            rebuilds the credentials image from the working tree, runs both scenarios
#   SKIP_BUILD=1 ./run-386.sh   reuse the existing c1-credentials image
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
[[ -z "${SKIP_BUILD:-}" ]] && ./stack.sh build credentials --force >/dev/null 2>&1
./stack.sh down >/dev/null 2>&1
./stack.sh up >/dev/null 2>&1      # infra (vault, identity, schema) + a fresh credentials database
start() { docker rm -fv c1-credentials >/dev/null 2>&1; docker run -d --name c1-credentials --network rcw-test --network-alias credential -p 3000:3000 \
  -e DATABASE_URL=postgres://postgres:postgres@c1-cred-db:5432/postgres -e IDENTITY_BASE_URL=http://identity-service:3332 \
  -e SCHEMA_BASE_URL=http://credential-schema:3333 "$@" c1-credentials >/dev/null
  for i in $(seq 45); do curl -sf -m 3 localhost:3000/health >/dev/null && return; sleep 2; done; echo "credentials-service not healthy"; return 1; }
rc=0
echo "== scenario 1: status list ON; BASE_URL is the internal address, PUBLIC_URL the external one; TTL=120"
start -e STATUS_LIST_ENABLED=true -e CREDENTIAL_SERVICE_BASE_URL=http://credential:3000 -e CREDENTIAL_SERVICE_PUBLIC_URL=http://localhost:3000 -e STATUS_LIST_TTL=120
./stack.sh gateway >/dev/null 2>&1
node e2e-386.mjs enabled || rc=1
echo; echo "== scenario 2: status list OFF"
start -e STATUS_LIST_ENABLED=false -e CREDENTIAL_SERVICE_BASE_URL=http://localhost:3000
node e2e-386.mjs disabled || rc=1
./stack.sh down >/dev/null 2>&1
exit $rc
