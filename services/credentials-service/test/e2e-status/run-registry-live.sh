#!/usr/bin/env bash
# Starts the stack with the status list on and applies the registry's verify rule to real responses.
cd "$(dirname "${BASH_SOURCE[0]}")"
./stack.sh down >/dev/null 2>&1; ./stack.sh up >/dev/null 2>&1
docker rm -fv c1-credentials >/dev/null 2>&1
docker run -d --name c1-credentials --network rcw-test --network-alias credential -p 3000:3000 -e DATABASE_URL=postgres://postgres:postgres@c1-cred-db:5432/postgres -e IDENTITY_BASE_URL=http://identity-service:3332 -e SCHEMA_BASE_URL=http://credential-schema:3333 -e STATUS_LIST_ENABLED=true -e CREDENTIAL_SERVICE_BASE_URL=http://credential:3000 -e CREDENTIAL_SERVICE_PUBLIC_URL=http://localhost:3000 c1-credentials >/dev/null
for i in $(seq 45); do curl -sf -m 3 localhost:3000/health >/dev/null && break; sleep 2; done
node registry-rule-live.mjs; rc=$?; ./stack.sh down >/dev/null 2>&1; exit $rc
