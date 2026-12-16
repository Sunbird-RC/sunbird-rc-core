#!/usr/bin/env bash
# Runs the W3C VC Data Model 2.0, EdDSA and ECDSA cryptosuite and Bitstring Status List test suites
# against RC through a test-only VC-API adapter (w3c-vc-api-adapter.mjs). See docs/conformance/README.md.
#
#   ./run-w3c.sh              build and test this checkout
#
# Optional: RESULTS_DIR, KEEP_STACK=true, SUITES (space-separated subset of: vcdm2 eddsa ecdsa bitstring).
# Needs docker compose v2, curl and python3, and ports 13332 and 13333 free.
# On Apple Silicon set DOCKER_DEFAULT_PLATFORM=linux/amd64.
#
# Exits 0 when the suites ran, whatever their results: the summary and the HTML reports are the
# output. Exits non-zero only when the stack or the suites could not be set up, including a suite
# that produced no test results.

set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
COMPOSE_FILE="$HERE/docker-compose.yml"

# Suite commits (W3C repos have no release tags); bump them together and re-check the results.
VCDM2_COMMIT="62836458636bd1b8309214626ec8fc85de43f8bd"
EDDSA_COMMIT="1e86cc4ca16d77eb76cd15e3905a624bc16c0879"
ECDSA_COMMIT="94dca21d8c1c7ad3dc31f21144d4d957567726b5"
BITSTRING_COMMIT="960ab9a3ad275bb5e56dd3f300939f83cba759b7"
IMPLEMENTATIONS_COMMIT="e39022e808515d3095180032bb3fcf2e1bd754e2"
# The ECDSA suite's postinstall clones these test vectors from main; cloning them first pins them.
ECDSA_VECTORS_COMMIT="ffa5f74f88f3ba50fcbd11f7bbd358ba5c804ae6"
# The VC Data Model 2.0 suite needs Node 24 (node:24-bookworm, pinned by digest)
NODE_IMAGE="node@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624"

SUITES="${SUITES:-vcdm2 eddsa ecdsa bitstring}"
WORK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/rc-w3c.XXXXXX")"
RESULTS_DIR="${RESULTS_DIR:-$WORK_DIR/results}"
KEEP_STACK="${KEEP_STACK:-false}"

compose() { docker compose -f "$COMPOSE_FILE" "$@"; }
log() { echo "==> $*"; }

# shellcheck disable=SC2329  # called by the trap below
on_exit() {
  status=$?
  if [[ "$status" -ne 0 ]]; then
    log "Setup failed (exit $status). Last container logs:"
    compose logs --tail 80 identity credential-schema credential || true
  fi
  if [[ "$KEEP_STACK" != "true" ]]; then
    log "Removing the test stack and its built images"
    compose down -v --remove-orphans --rmi local >/dev/null 2>&1 || true
  fi
  rm -rf "$WORK_DIR/schema.json" "$WORK_DIR/schema-response.json" "$WORK_DIR/localConfig.cjs"
  rmdir "$WORK_DIR" 2>/dev/null || true   # left in place only if the results went there
  exit "$status"
}
trap on_exit EXIT

log "Building and starting RC from this checkout"
compose up -d --build --wait db vault identity

log "Enabling the kv-v2 secrets engine identity-service stores keys in"
vault_cli() {
  compose exec -T -e VAULT_ADDR=http://127.0.0.1:8200 -e VAULT_TOKEN=conformance-root-token vault vault "$@"
}
if ! vault_cli secrets list -format=json | python3 -c 'import json,sys; sys.exit(0 if "kv/" in json.load(sys.stdin) else 1)'; then
  vault_cli secrets enable -path=kv kv-v2
fi

CONFORMANCE_STATUS_LIST_ENABLED=false CONFORMANCE_STATUS_LIST_BASE_URL='' \
  compose up -d --build --wait credential-schema credential

# RC signs with the key type of the issuer DID: Multikey (Ed25519) gives eddsa-rdfc-2022 proofs,
# JsonWebKey2020 (P-256) gives ecdsa-rdfc-2019 proofs.
create_issuer() {
  curl -fsS -X POST http://localhost:13332/did/generate -H 'Content-Type: application/json' \
    -d "{\"content\":[{\"alsoKnownAs\":[\"$1\"],\"services\":[],\"method\":\"rcw\",\"keyPairType\":\"$2\"}]}" \
    | python3 -c 'import json,sys; print(json.load(sys.stdin)[0]["id"])'
}
log "Creating the test issuer DIDs"
eddsa_did="$(create_issuer w3c-conformance-eddsa Multikey)"
ecdsa_did="$(create_issuer w3c-conformance-ecdsa JsonWebKey2020)"
echo "    eddsa: $eddsa_did"
echo "    ecdsa: $ecdsa_did"

# The suites send their own credentialSubject shapes, so the schema accepts any subject.
log "Creating a test schema that accepts any credential subject"
python3 - "$eddsa_did" > "$WORK_DIR/schema.json" <<'EOF'
import json, sys, uuid
print(json.dumps({
    "schema": {
        "type": "https://w3c-ccg.github.io/vc-json-schemas/",
        "version": "1.0.0",
        "id": str(uuid.uuid4()),
        "name": "w3c-conformance-credential",
        "author": sys.argv[1],
        "authored": "2026-01-01T00:00:00.000Z",
        "schema": {
            "$id": "W3cConformanceCredential-1.0",
            "$schema": "https://json-schema.org/draft/2019-09/schema",
            "description": "Any credential subject; used by the W3C test suites",
            # credential-schema requires these four keys (VCSchema.entity.ts); empty
            # properties plus additionalProperties: true still accepts any subject.
            "type": "object",
            "properties": {},
            "required": [],
            "additionalProperties": True,
        },
    },
    "tags": ["w3c-conformance"],
    "status": "PUBLISHED",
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
read -r schema_id schema_version < <(python3 -c '
import json, sys
s = json.load(open(sys.argv[1])).get("schema", {})
print(s["id"], s["version"])' "$WORK_DIR/schema-response.json")
echo "    $schema_id $schema_version"

# The suites run next to the adapter, so every endpoint is on localhost inside that container.
python3 - "$eddsa_did" "$ecdsa_did" > "$WORK_DIR/localConfig.cjs" <<'EOF'
import json, sys
eddsa, ecdsa = sys.argv[1], sys.argv[2]
base = "http://localhost:4000"
verify = {"id": f"{base}/credentials/verify", "endpoint": f"{base}/credentials/verify"}
config = {
    "settings": {"enableInteropTests": False, "testAllImplementations": False},
    "implementations": [{
        "name": "Sunbird RC",
        "implementation": "Sunbird RC (VC-API test adapter)",
        "issuers": [
            {"id": eddsa, "endpoint": f"{base}/issuers/eddsa/credentials/issue",
             "tags": ["vc2.0", "eddsa-rdfc-2022", "BitstringStatusList"], "supports": {"vc": ["1.1", "2.0"]}},
            {"id": ecdsa, "endpoint": f"{base}/issuers/ecdsa/credentials/issue",
             "tags": ["ecdsa-rdfc-2019"], "supportedEcdsaKeyTypes": ["P-256"], "supports": {"vc": ["1.1", "2.0"]}},
        ],
        "verifiers": [{**verify, "tags": ["vc2.0", "eddsa-rdfc-2022", "ecdsa-rdfc-2019", "BitstringStatusList"],
                       "supportedEcdsaKeyTypes": ["P-256"], "supports": {"vc": ["1.1", "2.0"]}}],
        "vpVerifiers": [{"id": f"{base}/presentations/verify", "endpoint": f"{base}/presentations/verify",
                         "tags": ["vc2.0"]}],
    }],
}
print("module.exports = " + json.dumps(config, indent=2) + ";")
EOF

mkdir -p "$RESULTS_DIR"
RESULTS_DIR="$(cd "$RESULTS_DIR" && pwd)"
network="$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' \
  "$(compose ps -q credential)")"

# Runs the given suites in one container next to the adapter.
run_suites() {
  log "Running the suites ($1) in $NODE_IMAGE"
  docker run --rm -i --network "$network" \
    -v "$HERE/w3c-vc-api-adapter.mjs:/adapter/adapter.mjs:ro" \
    -v "$WORK_DIR/localConfig.cjs:/adapter/localConfig.cjs:ro" \
    -v "$RESULTS_DIR:/results" \
    -e CREDENTIAL_URL=http://credential:3000 \
    -e SCHEMA_ID="$schema_id" -e SCHEMA_VERSION="$schema_version" \
    -e ISSUERS="{\"eddsa\":\"$eddsa_did\",\"ecdsa\":\"$ecdsa_did\"}" \
    -e SUITES="$1" \
    -e VCDM2_COMMIT="$VCDM2_COMMIT" -e EDDSA_COMMIT="$EDDSA_COMMIT" -e ECDSA_COMMIT="$ECDSA_COMMIT" \
    -e BITSTRING_COMMIT="$BITSTRING_COMMIT" \
    -e IMPLEMENTATIONS_COMMIT="$IMPLEMENTATIONS_COMMIT" -e ECDSA_VECTORS_COMMIT="$ECDSA_VECTORS_COMMIT" \
    "$NODE_IMAGE" bash -s <<'EOF'
set -euo pipefail
# The Bitstring Status List suite loads status lists over https only (self-signed is accepted).
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=localhost \
  -keyout /tmp/tls-key.pem -out /tmp/tls-cert.pem 2>/dev/null
TLS_KEY_FILE=/tmp/tls-key.pem TLS_CERT_FILE=/tmp/tls-cert.pem node /adapter/adapter.mjs >> /results/adapter.log 2>&1 &
for _ in $(seq 1 30); do curl -fsS -o /dev/null http://localhost:4000/health && break; sleep 1; done
curl -fsS -o /dev/null http://localhost:4000/health

# Smoke test: if RC can't issue a credential and verify it, the suites' results mean nothing
# (a negative test passes on any error), so stop here.
node -e '
  const issuer = JSON.parse(process.env.ISSUERS).eddsa;
  const post = (path, body) => fetch(`http://localhost:4000${path}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  (async () => {
    const issued = await post("/issuers/eddsa/credentials/issue", { credential: {
      "@context": ["https://www.w3.org/ns/credentials/v2"], type: ["VerifiableCredential"],
      issuer, credentialSubject: { id: "did:example:smoke-test" } } });
    if (issued.status !== 201) throw new Error(`issue returned ${issued.status}: ${await issued.text()}`);
    const { verifiableCredential } = await issued.json();
    const verified = await post("/credentials/verify", { verifiableCredential });
    if (verified.status !== 200) throw new Error(`verify returned ${verified.status}: ${await verified.text()}`);
  })().catch((e) => { console.error(`Smoke test failed: ${e.message}`); process.exit(1); });
'
echo "==> Smoke test passed: RC issued a credential and verified it"

declare -A repo=([vcdm2]=vc-data-model-2.0-test-suite [eddsa]=vc-di-eddsa-test-suite [ecdsa]=vc-di-ecdsa-test-suite
                 [bitstring]=vc-bitstring-status-list-test-suite)
declare -A commit=([vcdm2]=$VCDM2_COMMIT [eddsa]=$EDDSA_COMMIT [ecdsa]=$ECDSA_COMMIT [bitstring]=$BITSTRING_COMMIT)
not_run=()
for s in $SUITES; do
  echo "==> $s (${repo[$s]} @ ${commit[$s]:0:12})"
  dir=/work/$s
  git init -q "$dir"
  git -C "$dir" fetch -q --depth 1 "https://github.com/w3c/${repo[$s]}.git" "${commit[$s]}"
  git -C "$dir" checkout -q FETCH_HEAD
  if [ "$s" = ecdsa ]; then
    # postinstall skips its own clone of main when this directory exists
    v="$dir/tests/input/vc-di-ecdsa"
    git init -q "$v"
    git -C "$v" fetch -q --depth 1 https://github.com/w3c/vc-di-ecdsa.git "$ECDSA_VECTORS_COMMIT"
    git -C "$v" checkout -q FETCH_HEAD
  fi
  cd "$dir"
  npm ci --no-audit --no-fund --loglevel=error
  # pinned instead of the suite's pretest, which installs the implementations list from main
  npm install --no-save --no-audit --no-fund --loglevel=error \
    "vc-test-suite-implementations@github:w3c/vc-test-suite-implementations#$IMPLEMENTATIONS_COMMIT"
  cp /adapter/localConfig.cjs localConfig.cjs
  # the JSON reporter gives the counts; the interop reporter (npm test) gives the HTML report
  npx mocha tests/ --timeout 15000 --preserve-symlinks --reporter json --reporter-option "output=/results/$s.json" \
    > "/results/$s.mocha.log" 2>&1 || true
  npm run test --ignore-scripts > "/results/$s.log" 2>&1 || true
  [ -d reports ] && cp -r reports "/results/$s-report"
  # Test failures are the report. A suite without a usable report (mocha failed before running any
  # test) did not run, so the whole run fails after the remaining suites.
  if ! node -e '
    const r = require(process.argv[1]).stats;
    if (!r || !(r.tests > 0)) process.exit(1);
    console.log(`${process.argv[2]},${r.passes},${r.failures},${r.pending}`);
  ' "/results/$s.json" "$s" >> /results/summary.csv; then
    echo "$s,?,?,?" >> /results/summary.csv
    echo "$s did not run; see /results/$s.mocha.log" >&2
    not_run+=("$s")
  fi
done
[ "${#not_run[@]}" -eq 0 ] || { echo "Suites that did not run: ${not_run[*]}" >&2; exit 1; }
EOF
}

echo "suite,passed,failed,pending" > "$RESULTS_DIR/summary.csv"
data_model_suites="$(for s in $SUITES; do [[ "$s" == bitstring ]] || echo -n "$s "; done)"
[[ -n "${data_model_suites// }" ]] && run_suites "${data_model_suites% }"

if [[ " $SUITES " == *" bitstring "* ]]; then
  # Status lists are off by default, and with them on RC adds credentialStatus to every credential
  # and refuses VC 1.1, which would change the other suites' results. So only this suite runs with
  # them on. The list address points at the adapter's https port, which passes requests to RC.
  log "Restarting credentials-service with the status list on"
  CONFORMANCE_STATUS_LIST_ENABLED=true \
    CONFORMANCE_STATUS_LIST_BASE_URL=https://localhost:4443/credentials/status-list \
    compose up -d --wait --no-deps credential
  run_suites bitstring
fi

# Adapter responses by status. The suites count any HTTP error as a rejection, so RC server errors
# (5xx) and an unreachable RC (502) can make a negative test pass; this shows how many there were.
python3 - "$RESULTS_DIR/adapter.log" > "$RESULTS_DIR/adapter-status.csv" <<'EOF'
import collections, re, sys
counts = collections.Counter()
for line in open(sys.argv[1]):
    m = re.match(r"(GET|POST) (\S+) -> (\d+)$", line.strip())
    if m:
        method, path, status = m.groups()
        path = re.sub(r"^/issuers/[^/]+/", "/issuers/{name}/", re.sub(r"/status-list/.+", "/status-list/{id}", path))
        counts[(f"{method} {path}", status)] += 1
print("request,status,count")
for (request, status), n in sorted(counts.items()):
    print(f"{request},{status},{n}")
EOF

log "Results in $RESULTS_DIR"
column -s, -t < "$RESULTS_DIR/summary.csv" 2>/dev/null || cat "$RESULTS_DIR/summary.csv"
echo
column -s, -t < "$RESULTS_DIR/adapter-status.csv" 2>/dev/null || cat "$RESULTS_DIR/adapter-status.csv"
