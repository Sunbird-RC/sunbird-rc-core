# Exceptions and unsupported scenarios

Everything listed here is a known gap in the release gates in [README.md](README.md).
Each entry says what is not covered, why, and what removes it. Remove the entry when it's resolved.

Last reviewed: 2026-12-16.

## Security

### Fixable CRITICAL vulnerabilities (accepted temporarily)

The release image scan (`make scan-images`) blocks on any fixable CRITICAL vulnerability that is not
listed in [`.trivyignore`](../../.trivyignore). To land the gate without blocking releases, every
CRITICAL finding from the image scan on 2026-11-23 is accepted temporarily, and the fixes are deferred
to follow-up work.

**[`.trivyignore`](../../.trivyignore) is the single list of accepted CVEs.** For each one it gives
the package, installed and fixed versions, affected images, the reason, the owner and the expiry date.

- Owner: Kartheek. Expiry: 2027-01-31. After that date the CVEs are reported again and the release
  scan fails.
- Any new CRITICAL finding still blocks the release until it is fixed or added to `.trivyignore`.
- `form-data` 2.3.3 (CVE-2025-7783) and tomcat-embed-core 9.0.116 (CVE-2026-41293, CVE-2026-43512,
  CVE-2026-43515) were reported by a filesystem scan of the repository but are not in any released
  image, so they are not in `.trivyignore`. They should still be fixed in the follow-up.

## Tests not gated

| Area | Why | Resolution |
|---|---|---|
| credential-schema and credentials-service unit job | Their specs need Postgres (credential-schema: 25 of 81 fail without it) or a live identity-service (credentials-service: 20 of 210). They run in `node-integration` instead. | None needed; covered by integration job |
| metrics (Go) | Has no tests | Add tests |
| notification-service (Go) | `pkg/services/sms_service_test.go:69` uses a config field (`SmsAPI.RequestTemplate`) that no longer exists, so the package does not compile under `go test`. `go vet` also fails. | Fix the test, then add a Go job to `ci.yml` |
| id-gen-service, encryption-service (Java) | Not in CI; the image build runs `mvn clean install` with their tests | Add to CI if they gain meaningful tests |
| Registry tests on V2 stack | `make test-v2` covers one scenario (signing, attestation, wallet issuance). The rest of the Karate suite runs against `docker-compose-v1.yml` only | Run the remaining features against the V2 stack |
| Adopter Testing Postman collection (`services/adopter-testing.postman_collection.json`) | Not yet run in CI. Several requests have no assertions or depend on run order, so a pass would overstate coverage. | Fix the collection, then gate with Newman against the built images |
| End-to-end revoke → verify fails | No automated test | Part of SBCOSS-1206 / Postman gate |

## OIDF conformance

| Gap | Why | Resolution |
|---|---|---|
| OID4VCI flow tests (offer, token, credential) not run | The suite's issuer plan needs DPoP or mTLS sender-constrained tokens and `private_key_jwt`, mTLS or attestation client authentication. RC's token endpoint accepts only `none`. | Not ticketed yet (SBCOSS-1208 covers `tx_code` and Authorization Code + PKCE, not DPoP or client authentication) |
| HAIP plans (the only ones that count for OpenID certification) not run | Need wallet attestation and DPoP, and the Authorization Code flow with PKCE, which RC supports only through an external OIDC provider that the conformance stack doesn't include | DPoP and attestation: not ticketed yet. Authorization Code + PKCE: SBCOSS-1208 |
| Four https checks fail in the local and CI run (listed in `scripts/conformance/oid4vci-expected-failures.json`) | The test stack serves RC over http on the compose network | None needed. Three pass on the sandbox (https); the fourth, the token endpoint check, hasn't run there yet because the sandbox's AS metadata fetch fails first (the sandbox runs v2.1.0, which predates #398) |
| OID4VP verifier plan not run | The plan is alpha and not certifiable. Its test wallet signs SD-JWT credentials with an `x5c` certificate chain and an https `iss`, but RC (identity-service `verifyJwt`) resolves issuer keys only from a DID (in `kid`, or passed explicitly), so every positive test would fail | Decide whether RC should trust `x5c` issuers |

## W3C VC suites

Results of `scripts/conformance/run-w3c.sh` on 2026-12-16, with identical per-test results in every
run so far (local runs on Apple Silicon under amd64 emulation, and CI): VC Data Model 2.0
29 of 59 pass, EdDSA (`eddsa-rdfc-2022`) 40 of 43, ECDSA (`ecdsa-rdfc-2019`) 48 of 52 (1 pending),
Bitstring Status List 19 of 27 (0 fail, 8 pending). RC issues credentials with both cryptosuites that
pass the suites' issuer checks, verifies its own credentials, and with the status list on publishes
status list credentials that pass the Bitstring Status List data model checks.

| Gap | Why | Resolution |
|---|---|---|
| RC can't verify the suites' own credentials. Most verifier tests that expect a rejection pass only for this reason, so their passes don't show what RC checks | The suites sign their test credentials with `did:key` issuers. credentials-service resolves issuer DIDs through identity-service, which has no `did:key` method (`DID did:key:… not found`) | Not ticketed yet (SBCOSS-1209 covers `did:web`, not `did:key`) |
| The suites' verification method checks fail (EdDSA 1, ECDSA 2) | The suites read the issuer's verification method by decoding the DID as `did:key`; RC issues `did:rcw` DIDs. The EdDSA error names `7231`, the start of the RC DID's UUID | Same as above. Alternatively the suites could resolve DIDs over the VC-API, which they don't do today |
| EdDSA verifier: credentials with `proof.previousProof` or several proofs (2) | Signed by the suites with `did:key`, as above | Same as above |
| ECDSA verifier: the "Verify Proof" algorithm test (1) | The suite got no result from the verifier. Not investigated yet | Investigate after `did:key` is supported |
| Presentations: every presentation is rejected (VC Data Model 2.0: 9 tests) | `verifyPresentation` accepts only `Ed25519Signature2020` and `JsonWebSignature2020` presentation proofs (credentials-service `credentials.service.ts:546-550`). The suites send `DataIntegrityProof` presentations, and some unsigned ones | Add `DataIntegrityProof` presentation verification. Not ticketed yet |
| Issuing rejects valid VC 2.0 credentials (VC Data Model 2.0: 5 tests) | An `issuer` object with `name` or `description`, several `credentialSubject`s, and `relatedResource` make identity-service's JSON-LD signing fail (safe mode validation, protected term redefinition), and credentials-service returns 500. A `credentialSubject` without an `id` also returns 500 (`subjectId` is required when the credential is stored) | Not ticketed yet |
| Bitstring Status List: the suite doesn't test revocation or suspension | It never changes a status and has no negative verifier tests (`// TODO add verifier tests`), so passing shows that the status entry and list are well formed, not that RC refuses a revoked or suspended credential | RC's own tests must cover revoke or suspend, then verify |
| Bitstring Status List: the malformed status entry test passes for an unrelated reason | The suite sends the entry as `statusEntry`, which isn't a term in the VC 2.0 context, so JSON-LD signing fails (safe mode) and RC returns 500. RC doesn't check the entry itself | None needed for the suite. Undefined terms returning 500 instead of 400 is part of the issuing gaps above |
| Bitstring Status List: 8 pending tests | They check optional features RC doesn't use (`statusSize`, `statusMessage`, `statusReference`, a list credential `id`), so the suite skips them | None needed |
| Issuing accepts invalid credentials (VC Data Model 2.0: 16 tests) | credentials-service doesn't check the VC 2.0 data model before signing: a missing `VerifiableCredential` type or base `@context`, a `null` `id`, `validFrom` or `validUntil` that aren't date-time stamps, and `credentialStatus`, `credentialSchema`, `evidence`, `termsOfUse` or `refreshService` without a `type` are all issued | Not ticketed yet |

## Unsupported scenarios

| Scenario | Status |
|---|---|
| OpenID4VCI Authorization Code flow with PKCE | Supported when an external OIDC provider (Keycloak or another, `KEYCLOAK_PUBLIC_URL` / `OIDC_ISSUER`) is the authorization server; oid4vc-service has no `/authorize` of its own. Not covered by the OIDF conformance run, whose stack has no OIDC provider |
| OpenID4VP Presentation Exchange (`presentation_definition` / `presentation_submission`) | Implemented in oid4vc-service as a DIF Presentation Exchange v2.0 subset (`input_descriptors` field path/filter and format, `submission_requirements` all/pick). Not yet checked against a conformance suite |
| VC Data Model 2.0, Data Integrity EdDSA/ECDSA cryptosuites | Issuing with `eddsa-rdfc-2022` and `ecdsa-rdfc-2019` is implemented. The data model checks, `DataIntegrityProof` presentations and `did:key` issuers are not; see [W3C VC suites](#w3c-vc-suites) |
