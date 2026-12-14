#!/usr/bin/env bash
# Runs the OIDF OID4VCI 1.0 issuer metadata test against RC. See docs/conformance/README.md.
#
#   ./run-oid4vci.sh                     build and test this checkout
#   ISSUER_URL=https://... ./run-oid4vci.sh   test a deployment (GET requests only)
#
# Optional: CREDENTIAL_CONFIGURATION_ID, RESULTS_DIR, KEEP_STACK=true.
# Needs docker compose v2, curl, git, python3 with venv, and ports 8443, 8444, 13332,
# 13333 and 13400 free. On Apple Silicon set DOCKER_DEFAULT_PLATFORM=linux/amd64.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$HERE/docker-compose.yml"
EXPECTED_FAILURES="$HERE/oid4vci-expected-failures.json"

# Same release as the suite images (release-v5.3.5)
SUITE_REPO="https://gitlab.com/openid/conformance-suite.git"
SUITE_COMMIT="246b2c14b8562012b02d0ac462d667fe49e1a937"
SUITE_URL="https://localhost.emobix.co.uk:8443/"
SUITE_MTLS_URL="https://localhost.emobix.co.uk:8444/"

# Metadata test only; the flow tests need DPoP and client authentication (see EXCEPTIONS.md).
PLAN="oid4vci-1_0-issuer-test-plan[fapi_profile=vci][credential_format=sd_jwt_vc]\
[vci_grant_type=pre_authorization_code][client_auth_type=private_key_jwt][sender_constrain=dpop]\
[authorization_request_type=simple][vci_authorization_code_flow_variant=issuer_initiated]\
[fapi_request_method=unsigned][fapi_response_mode=plain_response][openid=plain_oauth]\
[grant_management=disabled][vci_credential_encryption=plain]:oid4vci-1_0-issuer-metadata-test"

ISSUER_URL="${ISSUER_URL:-}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rc-conformance.XXXXXX")"
RESULTS_DIR="${RESULTS_DIR:-$WORK_DIR/results}"
KEEP_STACK="${KEEP_STACK:-false}"
TEST_RAN=false

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }
log() { echo "==> $*"; }

# shellcheck disable=SC2329  # called by the trap below
on_exit() {
  status=$?
  if [[ "$status" -ne 0 ]]; then
    if [[ "$TEST_RAN" = "true" ]]; then
      log "Test failed (exit $status). Last container logs:"
    else
      log "Setup failed (exit $status). Last container logs:"
    fi
    compose logs --tail 80 || true
  fi
  if [[ "$KEEP_STACK" != "true" ]]; then
    # also deletes the RC images built for this run, so local runs don't fill the disk
    log "Removing the test stack and its built images"
    compose down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR/suite" "$WORK_DIR/venv" "$WORK_DIR/config.json" "$WORK_DIR/schema.json" "$WORK_DIR/schema-response.json"
  rmdir "$WORK_DIR" 2>/dev/null || true   # left in place only if the results went there
  exit "$status"
}
trap on_exit EXIT

# First SD-JWT credential configuration id in the metadata on stdin (or the one with scope $1)
pick_sd_jwt_config() {
  python3 -c '
import json, sys
want = sys.argv[1] if len(sys.argv) > 1 else ""
configs = json.load(sys.stdin).get("credential_configurations_supported", {})
for cid, c in configs.items():
    if c.get("format") in ("vc+sd-jwt", "dc+sd-jwt") and (not want or c.get("scope") == want):
        print(cid); break
' "$@"
}

if [[ -z "$ISSUER_URL" ]]; then
  log "Building and starting RC from this checkout"
  # Vault kv must exist before oid4vc-service starts, as it creates a DID at startup
  compose up -d --build --wait db vault identity

  log "Enabling the kv-v2 secrets engine identity-service stores keys in"
  vault_cli() {
    compose exec -T -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=conformance-root-token vault vault "$@"
  }
  if ! vault_cli secrets list -format=json | python3 -c 'import json,sys; sys.exit(0 if "kv/" in json.load(sys.stdin) else 1)'; then
    vault_cli secrets enable -path=kv kv-v2
  fi

  compose up -d --build --wait credential-schema credential oid4vc-service

  log "Creating a test issuer DID"
  issuer_did="$(curl -fsS -X POST http://localhost:13332/did/generate \
    -H 'Content-Type: application/json' \
    -d '{"content":[{"alsoKnownAs":["conformance-issuer"],"services":[],"method":"rcw"}]}' \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])')"
  echo "    $issuer_did"

  log "Creating an SD-JWT test schema"
  schema_name="conformance-test-credential"
  python3 - "$issuer_did" "$schema_name" > "$WORK_DIR/schema.json" <<'EOF'
import json, sys, uuid
issuer_did, name = sys.argv[1], sys.argv[2]
print(json.dumps({
    "schema": {
        "type": "https://w3c-ccg.github.io/vc-json-schemas/",
        "version": "1.0.0",
        "id": str(uuid.uuid4()),
        "name": name,
        "author": issuer_did,
        "authored": "2026-01-01T00:00:00.000Z",
        "schema": {
            "$id": "ConformanceTestCredential-1.0",
            "$schema": "https://json-schema.org/draft/2019-09/schema",
            "description": "Credential used by the OIDF conformance tests",
            "type": "object",
            "properties": {"name": {"type": "string"}},
            "required": ["name"],
            "additionalProperties": True,
        },
    },
    "tags": ["conformance"],
    "status": "PUBLISHED",
    "oid4vciConfig": {
        "oid4vciEnabled": True,
        "oid4vciFormats": ["vc+sd-jwt"],
        "vct": name,
        "display": [{"name": name, "locale": "en-US"}],
    },
}))
EOF
  status_code="$(curl -sS -o "$WORK_DIR/schema-response.json" -w '%{http_code}' \
    -X POST http://localhost:13333/credential-schema \
    -H 'Content-Type: application/json' --data @"$WORK_DIR/schema.json")"
  if [[ "${status_code:0:1}" != "2" ]]; then
    echo "Creating the schema failed (HTTP $status_code):" >&2
    cat "$WORK_DIR/schema-response.json" >&2
    exit 1
  fi

  issuer_for_suite="http://oid4vc-service:3400"
  config_id="${CREDENTIAL_CONFIGURATION_ID:-$(curl -fsS http://localhost:13400/.well-known/openid-credential-issuer \
    | pick_sd_jwt_config "$schema_name")}"
else
  issuer_for_suite="${ISSUER_URL%/}"
  config_id="${CREDENTIAL_CONFIGURATION_ID:-$(curl -fsS "$issuer_for_suite/.well-known/openid-credential-issuer" \
    | pick_sd_jwt_config)}"
fi

if [[ -z "$config_id" ]]; then
  echo "No SD-JWT credential configuration found in the issuer metadata" >&2
  exit 1
fi
log "Testing $issuer_for_suite, credential configuration $config_id"

log "Starting the conformance suite"
# Run the suite natively: under amd64 emulation its mongo won't start (no AVX)
env -u DOCKER_DEFAULT_PLATFORM docker compose -f "$COMPOSE_FILE" pull --quiet oidf-mongodb oidf-server oidf-nginx
env -u DOCKER_DEFAULT_PLATFORM docker compose -f "$COMPOSE_FILE" up -d oidf-mongodb oidf-server oidf-nginx
for _ in $(seq 1 60); do
  curl -fsk -o /dev/null "${SUITE_URL}api/runner/available" && break
  if [[ -z "$(compose ps -q --status running oidf-server)" ]]; then
    echo "The conformance suite server exited before it was ready" >&2
    exit 1
  fi
  sleep 5
done
curl -fsk -o /dev/null "${SUITE_URL}api/runner/available"

log "Fetching the suite's test runner ($SUITE_COMMIT)"
git init -q "$WORK_DIR/suite"
git -C "$WORK_DIR/suite" fetch -q --depth 1 "$SUITE_REPO" "$SUITE_COMMIT"
git -C "$WORK_DIR/suite" checkout -q FETCH_HEAD
python3 -m venv "$WORK_DIR/venv"
"$WORK_DIR/venv/bin/pip" install -q -r "$WORK_DIR/suite/scripts/requirements.txt"

# Client keys come from the suite's sample config, so none are stored here
python3 - "$WORK_DIR/suite" "$issuer_for_suite" "$config_id" > "$WORK_DIR/config.json" <<'EOF'
import json, sys
suite, issuer, config_id = sys.argv[1:4]
sample = json.load(open(f"{suite}/scripts/test-configs-rp-against-op/vci-issuer-test-config-client_attestation-client-auth-dpop.json"))
print(json.dumps({
    "alias": "rc-oid4vci-issuer",
    "description": "Sunbird RC oid4vc-service",
    "vci": {"credential_issuer_url": issuer, "credential_configuration_id": config_id},
    "client": {"client_id": "rc-conformance", "jwks": sample["client"]["jwks"]},
    "client2": {"client_id": "rc-conformance-2"},
}, indent=2))
EOF

expected_args=()
if [[ -z "$ISSUER_URL" ]] && [[ -f "$EXPECTED_FAILURES" ]]; then
  expected_args=(--expected-failures-file "$EXPECTED_FAILURES")
fi

log "Running the OID4VCI issuer metadata test"
mkdir -p "$RESULTS_DIR"
RESULTS_DIR="$(cd "$RESULTS_DIR" && pwd)"   # absolute: the runner runs from another directory
set +e
(
  cd "$WORK_DIR/suite/scripts"
  CONFORMANCE_SERVER="$SUITE_URL" CONFORMANCE_SERVER_MTLS="$SUITE_MTLS_URL" CONFORMANCE_DEV_MODE=1 \
    "$WORK_DIR/venv/bin/python" run-test-plan.py --export-dir "$RESULTS_DIR" --no-parallel --verbose \
    ${expected_args[@]+"${expected_args[@]}"} "$PLAN" "$WORK_DIR/config.json"
)
result=$?
set -e
TEST_RAN=true

if [[ -n "$(ls -A "$RESULTS_DIR")" ]]; then
  log "Results exported to $RESULTS_DIR"
fi
exit "$result"
