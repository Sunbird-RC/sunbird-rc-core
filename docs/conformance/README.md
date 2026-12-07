# Release validation and standards conformance

Tracks SBCOSS-1211. This page lists the automated checks that run on the V2 credential
services, which of them block a release, and the status of each standards conformance suite.
Known gaps and accepted exceptions are in [EXCEPTIONS.md](EXCEPTIONS.md).

## Quality gates

| Check | Where | Runs on | Blocks |
|---|---|---|---|
| Registry (Java) Karate e2e, V1 stack | `.github/workflows/maven.yml` (`make test`) | PR/push to `main`, `v*`, `release-*` that touch `java/`, the Java services, notification-service, metrics or the V1 stack files (see `paths` in the workflow); release (always) | PR, release |
| Registry Karate e2e, V2 stack: signing through credentials-service, attestation through claim-ms, wallet issuance of an attested record through oid4vc-service | `maven.yml` (`make test-v2`, after `make test`) | same as above, plus `docker-compose.yml` and `services/oid4vc-service/` | PR, release |
| Node build + unit tests: identity-service, oid4vc-service | `.github/workflows/ci.yml` `node-unit` | PR/push to `main`, `v*`, `release-*`; release | PR, release |
| Node build: credential-schema, credentials-service | `ci.yml` `node-unit` | same | PR, release |
| Integration tests (Postgres + Vault + identity-service): identity-service, credential-schema, credentials-service | `ci.yml` `node-integration` (`make -C services/<svc> test`) | same | PR, release |
| Dependency vulnerability scan (Trivy, `services/`) | `ci.yml` `dependency-scan` | same | No (report only, including CVEs accepted in `.trivyignore`; results in the Security tab and as an artifact; warns 30 days before a `.trivyignore` entry expires) |
| CodeQL (Java, JavaScript) | `.github/workflows/codeql-analysis.yml` | PR/push, weekly | No |
| OIDF OID4VCI 1.0 issuer metadata test (the V2 services built from the commit) | `.github/workflows/conformance.yml` (`scripts/conformance/run-oid4vci.sh`) | PRs to `main`, `v*`, `release-*` touching any of the four V2 services or `scripts/conformance/` | No (report only, see [OIDF conformance](#oidf-conformance)) |
| W3C VC Data Model 2.0, EdDSA, ECDSA and Bitstring Status List suites (the services built from the commit) | `conformance.yml` `w3c-vc-suites` (`scripts/conformance/run-w3c.sh`) | same | No (report only, see [W3C VC suites](#w3c-vc-suites)) |
| Image vulnerability scan of every published image (Trivy, fixable CRITICAL) | `manual.yml` → `make scan-images` | release | Release |

`manual.yml` (Build and Publish) runs `maven.yml` and `ci.yml` first. It builds images only if
both pass, and pushes only if the image scan passes. Locally, `make release` runs the same
sequence: `test`, `test-services`, `scan-images`, `push-images`.

### Release inputs (`manual.yml`)

| Input | Default | Effect |
|---|---|---|
| `version` | – (required) | Tag pushed for every image, e.g. `v2.1.2` (overrides `RELEASE_VERSION` in the Makefile) |
| `dry_run` | `false` | Runs all tests, builds and scans every image, but skips registry login and push. Use it to prove a release before publishing. |
| `tag_latest` | `false` | Also pushes `:latest`. Tick it only when releasing the newest release line, so a patch release from an older branch can't overwrite `:latest`. |

Local `make release` pushes only `:<version>` by default, like `manual.yml`. Add `PUSH_LATEST=true` to also push `:latest`.

### Getting changes to `main`

Release work currently lands on the release branch first (`v2.1.1` is ahead of `main`). Proposed flow:

1. Feature PRs target the active release branch (for example `v2.1.1`). CI runs on PRs to `main`, `v*` and `release-*`.
2. After a release is published from that branch, open a PR from the release branch into `main`, and resolve conflicts with any commits that exist only on `main`.
3. Fixes needed on both branches are cherry-picked to the other with `git cherry-pick -x`, so the origin commit is recorded.

### Running the gates locally

```sh
make test-services          # V2 integration tests, needs docker-compose
make build test-v2          # registry on the V2 stack (Karate, java/apitest/src/test/java/e2e/v2)
make build scan-images      # build every image, then scan it (needs trivy)
```

`make test-services` binds ports 3332, 3333 and 8200, and `make test-v2` the ports of `docker-compose.yml`. Stop any local stack that uses them first.

## Standards conformance suites

| Suite | Status | Blocked by |
|---|---|---|
| W3C VC Data Model 2.0 test suite | Integrated, report only (`conformance.yml`). 29 of 59 pass | `did:key` resolution and VC 2.0 data model gaps. See [EXCEPTIONS.md](EXCEPTIONS.md#w3c-vc-suites) |
| W3C Data Integrity EdDSA / ECDSA cryptosuite suites | Integrated, report only (`conformance.yml`). EdDSA 40 of 43, ECDSA 48 of 52 pass (1 pending) | `did:key` resolution. Most verifier passes are rejections of credentials RC can't resolve. See [EXCEPTIONS.md](EXCEPTIONS.md#w3c-vc-suites) |
| W3C Bitstring Status List suite | Integrated, report only (`conformance.yml`), with the status list on. 19 of 27 pass, 0 fail, 8 pending (optional features RC doesn't use) | The suite never revokes or suspends a credential, so it checks the status list format, not revocation. See [EXCEPTIONS.md](EXCEPTIONS.md#w3c-vc-suites) |
| OIDF OpenID4VCI conformance | Metadata test integrated, report only (`conformance.yml`). Flow tests not run | The flow tests need DPoP and client authentication (`private_key_jwt`, mTLS or attestation), which aren't ticketed yet. Authorization Code + PKCE works only through an external OIDC provider, which the test stack doesn't include. See [EXCEPTIONS.md](EXCEPTIONS.md#oidf-conformance) |
| OIDF OpenID4VP conformance | Not integrated | RC verifies SD-JWT issuers only through a DID in `kid`; the suite's test wallet signs with an `x5c` certificate chain. See [EXCEPTIONS.md](EXCEPTIONS.md#oidf-conformance) |
| SD-JWT reference vectors (RFC 9901) | Not integrated | No blocker; next step |

When a suite is integrated it is added to the table above with the job that runs it.
Until the feature it tests lands, it runs as report-only.

### OIDF conformance

`scripts/conformance/run-oid4vci.sh` runs the OpenID Foundation suite's OID4VCI 1.0 issuer
metadata test. It builds identity-service, credential-schema, credentials-service and
oid4vc-service from the checkout, starts them with the suite (release `v5.3.5`, pinned by tag
and image digest) using `scripts/conformance/docker-compose.yml`, creates a test issuer DID and
an SD-JWT schema, runs the test, then removes the stack.

```sh
scripts/conformance/run-oid4vci.sh                                          # build and test this checkout
ISSUER_URL=https://sandbox-rc.sunbird.org scripts/conformance/run-oid4vci.sh   # test a deployment (GET requests only)
```

- Exit code 0 means the failures and warnings match
  `scripts/conformance/oid4vci-expected-failures.json` exactly. A new failure or warning fails the
  run, and so does a listed one that no longer happens: remove its entry when it's fixed.
- `ISSUER_URL` mode doesn't use the expected-failures file, so every failure is reported.
- Results (the suite's exported logs) go to `RESULTS_DIR`. In CI they're uploaded as the
  `oidf-oid4vci-results` artifact. `KEEP_STACK=true` leaves the containers running.
- Needs ports 8443, 8444, 13332, 13333 and 13400 free. On Apple Silicon, set
  `DOCKER_DEFAULT_PLATFORM=linux/amd64`.
- Only the metadata test runs. The suite's flow tests need features RC doesn't have yet;
  see [EXCEPTIONS.md](EXCEPTIONS.md#oidf-conformance).
- This is not OpenID certification. Certification needs the HAIP test plans to pass in full on
  the OIDF-hosted suite. Describe results as "tested against the OIDF conformance suite".

### W3C VC suites

`scripts/conformance/run-w3c.sh` runs the W3C VC Data Model 2.0, `eddsa-rdfc-2022`,
`ecdsa-rdfc-2019` and Bitstring Status List test suites. It builds identity-service, credential-schema and
credentials-service from the checkout and starts them with `scripts/conformance/docker-compose.yml`.
It then creates one issuer DID per cryptosuite and a schema that accepts any credential subject, and
runs the suites in a Node container next to `scripts/conformance/w3c-vc-api-adapter.mjs`.

The suites call issuers and verifiers through the W3C VC-API. RC's `POST /credentials/issue` and
`POST /credentials/verify` take different request and response shapes, so the adapter converts them.
It is test-only and is not part of any release image:

| VC-API endpoint (adapter) | RC endpoint |
|---|---|
| `POST /issuers/{eddsa,ecdsa}/credentials/issue` | `POST /credentials/issue` with that issuer's DID and the test schema |
| `POST /credentials/verify`, `POST /presentations/verify` | `POST /credentials/verify`. RC answers 200 with `verified: false`, but the suites count only an HTTP error as a rejection, so the adapter returns 400 |
| `GET /credentials/status-list/<id>` (also over https) | `GET /credentials/status-list/<id>`, unchanged |

Status lists are off by default, and with them on RC adds `credentialStatus` to every credential and
refuses VC 1.1 JSON-LD credentials, which would change the other suites' results. So the Bitstring
Status List suite runs last, after credentials-service is restarted with `STATUS_LIST_ENABLED=true`
(set through `CONFORMANCE_STATUS_LIST_ENABLED` in `scripts/conformance/docker-compose.yml`, so
`STATUS_LIST_*` variables in your shell don't change the results).
The suite loads status list credentials over https only, so `STATUS_LIST_BASE_URL` points at the
adapter's https port (self-signed certificate), which passes the request to RC.

```sh
scripts/conformance/run-w3c.sh                     # build and test this checkout
SUITES="eddsa bitstring" scripts/conformance/run-w3c.sh   # run some of the suites
```

- Before the suites, a smoke test issues a credential through the adapter and verifies it. If that
  fails, the run stops: the suites count any HTTP error as a rejection, so their results would
  mean nothing.
- Exit code 0 means the suites ran, whatever their results. Non-zero means the stack or the suites
  couldn't be set up, the smoke test failed, or a suite produced no test results (it shows as `?`
  in `summary.csv`).
- Results go to `RESULTS_DIR`: `summary.csv` (passed, failed and pending per suite), each suite's
  mocha JSON and HTML report, the adapter log, and `adapter-status.csv` (the adapter's responses by
  status). RC server errors (5xx) also count as rejections, so check `adapter-status.csv` before
  reading a negative test's pass as RC rejecting the input. In CI the job summary shows both tables
  and the files are uploaded as the `w3c-suite-results` artifact. `KEEP_STACK=true` leaves the
  containers running.
- Each suite runs twice: once with mocha's JSON reporter for the counts, once with the suite's own
  reporter for the HTML report. The suites have no reporter that gives both. The two runs gave the
  same per-test results every time so far, but they are separate runs.
- The suites, the implementations list they read, the ECDSA test vectors and the Node image are
  pinned, so two runs of the same checkout give the same results. Bump the commits in
  `run-w3c.sh` together and re-check the results.
- `node --test scripts/conformance/w3c-vc-api-adapter.test.mjs` tests the adapter against a stub of
  credentials-service. CI runs it before the suites.
- Needs ports 13332 and 13333 free. On Apple Silicon, set `DOCKER_DEFAULT_PLATFORM=linux/amd64`.
- `run-w3c.sh` and `run-oid4vci.sh` use the same Compose project (`rc-conformance`) and ports, and
  each removes the stack when it ends. Don't run them at the same time.
- The job is report-only: it doesn't fail the pull request. Known gaps are in
  [EXCEPTIONS.md](EXCEPTIONS.md#w3c-vc-suites).

## Regression tests for fixed defects

Every bug fix to a V2 service must include a spec that fails before the fix and passes after it.
Put it next to the code it covers, in `*.spec.ts`, and reference the issue key in the `it(...)` title, e.g.
`it('SBCOSS-1234: returns 400, not 500, when schema.description is missing', ...)`.
CI runs these specs automatically as part of `node-unit` / `node-integration`.
