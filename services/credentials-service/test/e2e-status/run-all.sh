#!/usr/bin/env bash
# Runs EVERYTHING in the right order against real services and prints one summary.
#   ./run-all.sh            full run (builds images the first time; about 10 minutes the very first time)
#   SKIP_OUTAGE=1 ./run-all.sh      skip the signer-outage scenario (saves about 70 s)
#   KEEP=1 ./run-all.sh             leave the stack running afterwards (default: remove it)
# Needs: docker, node 18+, and the Postman CLI (or newman as a fallback).
set -uo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$HERE"
PM="$HERE/postman"
ENVF="$PM/local.postman_environment.json"
declare -a NAMES=() RESULTS=()

if command -v postman >/dev/null 2>&1; then
  run_pm() { postman collection run "$1" -e "$ENVF" --disable-unicode; }
elif command -v newman >/dev/null 2>&1 || command -v npx >/dev/null 2>&1; then
  run_pm() { (command -v newman >/dev/null 2>&1 && newman run "$1" -e "$ENVF") || npx -y newman run "$1" -e "$ENVF"; }
else
  echo "need the Postman CLI or newman" >&2; exit 2
fi

step() { # name, command...
  local name="$1"; shift
  printf '\n\033[1;34m######## %s\033[0m\n' "$name"
  if "$@"; then NAMES+=("$name"); RESULTS+=("PASS"); else NAMES+=("$name"); RESULTS+=("FAIL"); fi
}

step "stack: OLD code, fresh database"        ./stack.sh up-old
step "node: seed with the old code"           node e2e.mjs seed-old
step "postman: upgrade 1/2 (seed, old code)"  run_pm "$PM/C1-Upgrade-1-seed-old-code.postman_collection.json"
step "stack: upgrade to the NEW code"         ./stack.sh upgrade
step "node: post-upgrade checks"              node e2e.mjs post-upgrade
step "postman: upgrade 2/2 (verify, new code)" run_pm "$PM/C1-Upgrade-2-verify-new-code.postman_collection.json"
step "postman: core status collection"        run_pm "$PM/C1-Status-Lists.postman_collection.json"
step "postman: C2 deep checks (bits, rules)"  run_pm "$PM/C2-Suspension-Deep-Checks.postman_collection.json"
step "stack: gateway (real nginx)"            ./stack.sh gateway
step "postman: gateway collection"            run_pm "$PM/C1-Status-Lists-Gateway.postman_collection.json"
step "node: full lifecycle (bits, concurrency, outage, DB)" node e2e.mjs main

[[ -z "${KEEP:-}" ]] && ./stack.sh down >/dev/null 2>&1

printf '\n\033[1m==================== SUMMARY ====================\033[0m\n'
fail=0
for i in "${!NAMES[@]}"; do
  printf '  %-4s %s\n' "${RESULTS[$i]}" "${NAMES[$i]}"
  [[ "${RESULTS[$i]}" == FAIL ]] && fail=1
done
[[ $fail -eq 0 ]] && echo "ALL GREEN" || echo "FAILURES: see the output above"
exit $fail
