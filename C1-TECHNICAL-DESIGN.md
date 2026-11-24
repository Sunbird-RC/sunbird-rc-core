# C1 Developer Guide: Credential Status, Start to Finish

**Who this is for.** A developer who has to review, run, debug or extend this work and wants to understand **all** of it: what the code did before, what changed, why each change exists, and what every touched file now does.

**Where the code is.** Branch `feat/c1-status-lists`: PR #386's three commits, then one C1 commit, on top of `v2.1.1` (`69c5ec9f`). 40 files changed against the base. Almost everything is in `services/credentials-service`.

## How to read this guide

| If you want... | Read |
|---|---|
| The idea in five minutes | Parts 1 and 2 |
| Why each change exists, with context | Part 4 (nine chapters) |
| What happens to one credential, with the functions involved | Part 5 |
| What every file does now | Part 6 (all 40 files) |
| To run, test or debug | Parts 7 and 8 |
| Limits, risks, what the manager asked for | Parts 9 and 10 |

## Contents

1. [The idea: what a status list is](#part-1-the-idea-what-a-status-list-is)
2. [The starting point: how status worked on v2.1.1](#part-2-the-starting-point-how-status-worked-on-v211)
3. [The two pull requests and how they stack](#part-3-the-two-pull-requests-and-how-they-stack)
4. [The changes, chapter by chapter](#part-4-the-changes-chapter-by-chapter)
5. [One credential's life, with the functions](#part-5-one-credentials-life-with-the-functions)
6. [File-by-file reference (all 40 files)](#part-6-file-by-file-reference-all-40-files)
7. [Configuration, data model, API](#part-7-configuration-data-model-api)
8. [Testing and debugging](#part-8-testing-and-debugging)
9. [Security, concurrency, operations](#part-9-security-concurrency-operations)
10. [Limits, and the manager's review points](#part-10-limits-and-the-managers-review-points)

---

# Part 1: The idea: what a status list is

A verifiable credential is **signed once and cannot be edited**. If it must later be cancelled (a degree withdrawn, a licence revoked), the issuer needs another channel. The channel is a **status list**:

- A long row of bits, one **position** per credential. `0` = fine, `1` = revoked.
- Each credential carries a small entry saying "my list is L, my position is N".
- The list is itself a signed credential, so nobody can flip bits without the issuer's key.
- A verifier downloads the **whole** list and reads one position. The issuer never learns which credential was checked, which is the privacy point.

Revoking = set bit N, re-sign the list. Verifying = read bit N.

**Two formats exist, and this work uses both**

| | W3C Bitstring Status List | IETF Token Status List |
|---|---|---|
| Standing | W3C Recommendation, May 2025 | IETF draft (`draft-ietf-oauth-status-list`) |
| Carrier | A signed credential (`BitstringStatusListCredential`) | A signed JWT (`typ: statuslist+jwt`) |
| Position 0 is | the **left-most** bit of byte 0 | the **right-most** bit of byte 0 |
| Compression | gzip, base64url, multibase `u` prefix | zlib, base64url |
| Used for | JSON-LD and JWT credentials | SD-JWT VC (what SD-JWT verifiers read) |

Both are **views of the same stored bits**. The token endpoint converts on the fly.

**Two more background ideas**

- **VC Data Model 1.1 vs 2.0.** Two W3C generations with different JSON-LD contexts (`.../2018/credentials/v1` and `.../ns/credentials/v2`). 2.0 renames `issuanceDate`/`expirationDate` to `validFrom`/`validUntil`. The Bitstring Status List is defined for **2.0 only**, and the 2.0 context already defines its terms.
- **JSON-LD signing and "safe mode".** A JSON-LD signature is computed over statements derived from the credential through its `@context`. A field no context defines is silently dropped, so it would be **unsigned**. Safe mode refuses to sign in that case. For status this matters: if `statusListIndex` were unsigned, a holder could change `4172` to an unused position and dodge revocation.

---

# Part 2: The starting point: how status worked on v2.1.1

The status feature existed but was switched on by `STATUS_LIST_ENABLED=true`, and it had these paths:

```
ISSUE   credentials.service.issueCredential
          allocateIndex(issuer)       sequential: 0, 1, 2, ... from a 100,000-bit RevocationList2020 list
          buildCredentialStatus()     an old-style RevocationList2020Status entry
          (if allocation failed: log it and issue the credential anyway)

VERIFY  verifyCredential
          isRevoked(list, index)      true/false; returns FALSE on every error
          response: checks[0].revoked = 'OK' | 'NOK', or the key is ABSENT

REVOKE  deleteCredential
          UPDATE credential SET status = REVOKED
          then try to set the bit (failure only logged)

LIST    setRevoked: read the list, set the bit, sign, write.  No guard against a second writer.
```

**What this caused**

| # | Defect | Consequence |
|---|---|---|
| 1 | Missing `revoked` key when status couldn't be checked | A never-checked credential read as valid |
| 2 | `isRevoked` returned `false` for a missing, empty or corrupt list | A damaged list made revoked credentials look valid |
| 3 | Database updated first, list second, failure ignored | Database says revoked, published list says valid |
| 4 | No guard on list writes | Two simultaneous revokes: the later write erased the other's bit |
| 5 | Allocation failure was swallowed | A credential that can never be revoked |
| 6 | Sequential positions, 100,000 bits | Position leaks issue time and group size; below the 131,072 standard minimum |
| 7 | Experimental draft format, non-URL address | Other systems can't read it |
| 8 | JSON-LD + status entry + default `v1` context | Failed at signing ("Safe mode validation error") |
| 9 | JSON-LD + status entry | Failed at verification: the library throws without a `checkStatus` function |
| 10 | The presentation service (`oid4vp`) treated a missing status as fine | The above would be bypassed one layer up |
| 11 | SD-JWT carried no IETF status reference (issue #381) | Outside verifiers could not detect revocation |
| 12 | Subject claims spread into the SD-JWT after the issuer's | A subject claim named `status`/`cnf`/`iss` could overwrite the issuer's |
| 13 | The signer returns `proof` as `[ {}, {proof} ]` when the payload already has a `proof` key | Every list was stored and served with an unreadable proof (found in the end-to-end run) |
| 14 | The code stored its own list skeleton, not the document the signer signed | No list's signature could ever verify (found in the end-to-end run) |

Defects 13 and 14 predate this work. They stayed hidden because nothing verified a list's signature and because unit tests mock the signer.

---

# Part 3: The two pull requests and how they stack

```
69c5ec9f  v2.1.1 tip (base)
   |
3eb58313  PR #386   mirror the status allocation into the SD-JWT status.status_list claim
1a930616  PR #386   serve the IETF status list token; point status.status_list at it
f28c44cb  PR #386   build the URI from CREDENTIAL_SERVICE_PUBLIC_URL; expose it through nginx
   |
514467fe  C1 (this work)
```

## PR #386 (fixes issue #381)

**Problem.** An outside verifier holding an SD-JWT had no way to find the list, and the list format wasn't one SD-JWT verifiers read.

**What it adds**

| Piece | File |
|---|---|
| `GET /credentials/status-list/:id/token`: an issuer-signed `statuslist+jwt` built from the same stored bits, `Cache-Control: max-age=<ttl>` | controller, `status-list.service.ts` |
| The bit-order and compression conversion (`encodeStatusList`) | `revocation-list.helper.ts` |
| `status.status_list = { idx, uri }` in the SD-JWT payload, plain text | `credential-format.service.ts` |
| One address helper, so the credential's `uri` and the token's `sub` are always equal | `status-list-uri.ts` |
| `CREDENTIAL_SERVICE_PUBLIC_URL` (the default internal address is unreachable from outside) | compose, `.env.sample` |
| One nginx location, GET only, only `/credentials/status-list/` | `nginx.conf` |
| Tests, including issue, fetch token, revoke, fetch token | specs |

**What it relies on.** It reads the credential's existing status entry to build the claim, so it depends on allocation already working. It does not touch allocation, verification or revocation.

## Why C1 is stacked on it

Both change the same files. As two independent PRs against `v2.1.1`, whichever merges second conflicts. Stacked: **merge #386 first, and C1 applies on top; the diff of C1 against #386 is exactly C1.**

## How C1 treats the PR's code

| In the PR | What C1 did |
|---|---|
| Token endpoint, headers, `Cache-Control: max-age=<ttl>` | Kept as written |
| The token handler's call shape `(id, res)` | Kept; `req` added as an optional last parameter (for `If-None-Match`) |
| `getStatusListToken` returning `{ token, ttl }` | Returns `{ token, ttl, etag }`, reusing a signed token until the list changes or `ttl` passes |
| SD-JWT claim built by parsing the credential's entry | Kept as a fallback. The issuer now passes the allocated list **explicitly**, because C1's new entries hold a URL, not the list id the token address needs |
| `statusListTokenUri` | Kept; a superset file adds trailing-slash trimming and more helpers; the PR's three tests are kept verbatim |
| The PR's flow test | Adapted to random positions and a transaction; every token assertion kept |
| nginx location | Kept; `access_log off` added |

---

# Part 4: The changes, chapter by chapter

Each chapter gives **context** (the situation), **change** (what the code now does), **why this way** (alternatives rejected), and **where** (files).

## Chapter 1. The verification result: three answers and a policy

**Context.** Defects 1 and 2: "could not check" looked like "valid".

**Change.** Verification always returns a status of `OK`, `FAILED` or `NOT_CHECKED`, with a reason, and one overall `verified`.

```json
{ "verified": true, "status": "ISSUED",
  "checks": [{ "proof": "OK", "expired": "OK", "validFrom": "OK",
               "status": "OK", "statusAccepted": true,
               "statusDetails": [{ "purpose": "revocation", "result": "OK" }],
               "revoked": "OK" }],
  "warnings": [] }
```

- `verified` is true only if the signature is valid, the credential has not expired, it has started (clock skew allowed), and the status is **accepted by the policy**.
- **The policy** decides what to do with `NOT_CHECKED`. If the issuer **promised nothing** (no status entry, or mdoc), it is accepted with a warning. If the credential **declared** a status that could not be checked, it is rejected. `ALLOW_UNCHECKED_STATUS=true` relaxes the second case; the result still says `NOT_CHECKED`.
- **Stored state.** If a credential has a status entry, **the list decides** and the stored state can only add `FAILED` (revoked). If it has **no** entry, the stored state is the only status source this service has, so active gives `OK` (reason `DB_STATE`) and revoked gives `FAILED`.
- **Compatibility.** The old `revoked` key stays (deprecated), omitted when `NOT_CHECKED`; everything new is additive.

**Why this way.** Two results plus bug fixes would still conflate "found out" with "what we do about it". Rejecting every `NOT_CHECKED` would break every credential issued before status existed. A policy keeps old credentials usable and is fail-closed exactly where the issuer made a promise.

**The one judgement call.** The no-entry rule above. A reviewer may read "the database can never produce `OK`" as covering it too; the fix is one line in `evaluateStatus`.

**Where.** `credentials.service.ts` (`evaluateStatus`, `buildVerifyResult`), `dto/verify-response.dto.ts`.

## Chapter 2. Trusting the list itself

**Context.** The list was believed without checking it (review point 3). Building the check exposed defects 13 and 14.

**Change.** Before any bit is read, `verifyStatusListCredential` checks:

1. **Issuer:** the list's issuer is the credential's own issuer, or is in `STATUS_TRUSTED_ISSUERS`.
2. **Validity dates:** `validFrom` is not in the future and `validUntil` has not passed (clock skew allowed).
3. **Signature:** verifies. A verified list is remembered for 60 s, keyed by a hash of its exact content, so a revocation (which changes the content) is re-checked immediately.
4. **Length** (Bitstring lists): at least `STATUS_LIST_MIN_LENGTH` (131,072).

Any failure gives `NOT_CHECKED` with a W3C error name: `STATUS_VERIFICATION_ERROR`, `STATUS_RETRIEVAL_ERROR`, `STATUS_LIST_LENGTH_ERROR`, `RANGE_ERROR`, `MALFORMED_VALUE_ERROR`.

**The signing fix (defects 13 and 14).** Confirmed directly against the real signer:
- The skeleton carried `proof: {}`, so the signer returned `proof` as an array. Now the skeleton has **no** `proof` key.
- The signer adds the Ed25519 suite context to `@context` and signs that document. The code stored its own copy without it, so the stored list could never verify. Now `signList` returns the **signer's document** and that is what is stored.
- Lists already stored the old way are repaired **on read** by `repairSignedList`: an array proof becomes the real proof object, and the suite context for the proof type is appended. That recreates exactly what the signer saw. It is deterministic, it fixes the public endpoint immediately, and it needs no data migration.

**Why not fetch lists from other hosts.** Following an address inside an untrusted credential would let that credential make this server request arbitrary hosts (SSRF). Such lists report `NOT_CHECKED / REMOTE_LIST_NOT_SUPPORTED`. This was set aside by the product owner; the trust and verification hooks are in place for a safe fetcher later.

**Where.** `credentials.service.ts` (`verifyStatusListCredential`, `checkStatusEntry`), `status-list.service.ts` (`checkBit`, `signList`), `status-list-repair.ts`.

## Chapter 3. Formats and issuing

**Context.** Defects 7, 8, 9, 11 and review points 1 and 2.

**Change**

| Credential | Status form |
|---|---|
| JSON-LD (`ldp_vc`) | W3C `BitstringStatusListEntry`, credential issued as **VC 2.0** |
| JWT VC (`jwt_vc_json`) | Same, inside the credential claim, **VC 2.0** |
| SD-JWT VC (`vc+sd-jwt`) | IETF `status.status_list = { idx, uri }` **plus** the W3C entry (maintainers asked to keep it) |
| mdoc | No status; reported `NOT_CHECKED / UNSUPPORTED_FORMAT`; takes no list position |

```json
"credentialStatus": {
  "id": "https://host/credentials/status-list/<listId>#4172",
  "type": "BitstringStatusListEntry",
  "statusPurpose": "revocation",
  "statusListIndex": "4172",
  "statusListCredential": "https://host/credentials/status-list/<listId>"
}
```

- **VC 2.0 upgrade (`upgradeToVc2`).** When a JSON-LD or JWT credential gets a status entry, its context becomes exactly `https://www.w3.org/ns/credentials/v2` and `issuanceDate`/`expirationDate` become `validFrom`/`validUntil`. The alternative, StatusList2021 for 1.1, is itself a superseded draft, which is what this work moves away from. The cost: each schema's own context must work with 2.0.
- **The `checkStatus` no-op.** The signature library refuses to verify any credential with a `credentialStatus` unless it is given a `checkStatus` function. The service passes a no-op and evaluates status itself right afterwards.
- **The list's public id.** A list has two names: an internal id (a DID, the database key, stored on each credential row) and a public reference (a URL, written into credentials). `publicRef` and `localListId` convert between them.
- **The SD-JWT claim** takes the allocated list explicitly (see Part 3), with the PR's entry-parsing as a fallback.
- **mdoc** carries no reference inside the signed mdoc and the token's CBOR form is not produced, so it stays `NOT_CHECKED` (the review allows that). It no longer takes a position it could never use.

**Where.** `credentials.service.ts` (`issueCredential`, `upgradeToVc2`), `credential-format.service.ts`, `status-list.service.ts` (`buildCredentialStatus`, `publicRef`, `localListId`, `listSkeleton`), `status-list-uri.ts`.

## Chapter 4. Allocating positions: random, reserved, one transaction

**Context.** Defect 6 and review point 9.

**Change.** Positions are drawn **at random** and **reserved** so two credentials can never share one:

```
loop (max 10 rounds):
  info = RevocationLists[issuer]
  none, or an old-format list?  -> start a new list, loop again
  capacity = floor(latestListLength * STATUS_LIST_FILL_LIMIT)       (default 50%)
  one transaction:
      slot = UPDATE RevocationLists SET lastCredentialIdx = lastCredentialIdx + 1
             WHERE issuer, current list, lastCredentialIdx < capacity
      no row?  full or already rotated
      up to 50 times: idx = randomInt(listLength)
                      INSERT (listId, idx) INTO StatusListAllocations ON CONFLICT DO NOTHING
                      inserted?  return idx
      none free?  throw  -> the transaction rolls the counter increment back
  full? start a new list, loop again
```

- Random so a position reveals neither when a credential was issued nor how many share the list.
- The **primary key** `(listId, idx)` makes a duplicate impossible under concurrency; the loser redraws. (Alternatives rejected: a bitmap on the list row rewrites 16 KB per issue; a pre-shuffled pool needs a big pre-built structure.)
- **One transaction** so a failed reservation never leaves the counter advanced.
- **50% fill limit** because random draws collide more as a list fills (about two tries at 50%, ten at 90%), while half of 131,072 still gives tens of thousands of credentials of cover.
- **131,072 minimum**, the standard's recommendation for group privacy. Each list stores its own length, so a later default change never breaks existing lists.
- **Legacy lists** are never allocated from again; the first allocation after the upgrade finds an old-format list and starts a new Bitstring list.
- **`rotateList`** shares one in-flight creation per issuer, so 200 simultaneous first issuances create one list, not 200 (that cut about 300 logged errors to near zero).
- **Failure fails the request.** If a position can't be reserved, issuance fails. A credential is never issued without a way to revoke it.

**Where.** `status-list.service.ts` (`allocateIndex`, `rotateList`, `doRotateList`, `createNewList`), schema and migrations (`RevocationLists.latestListFormat`, `latestListLength`, `StatusListAllocations`).

## Chapter 5. Revoking reliably

**Context.** Defects 3 and 4, and review point 6.

**Change.** The flow is now:

```
DELETE /credentials/:id
 1. one write: status = REVOKED, statusListSynced = false, updated_at = now
 2. immediately: applyPendingRevocations(list)           failure is logged, not fatal
        group pending revocations by list
        setRevokedBatch: read list; set all the bits; sign; 
                         UPDATE list ... WHERE encodedList = <what I read>     (compare-and-swap)
                         no row matched?  someone else wrote: re-read and redo (max 5, then error)
        mark each credential synced, one row per statement, in id order
 3. worker, every 60 s: apply anything still pending; alert if one has waited too long
 4. worker, every 6 h:  full comparison of the database against every list (Chapter 6)
```

- **Pending marker.** `statusListSynced=false` is written **in the same statement** as `status=REVOKED`, so intent and state cannot diverge, and "revoked and not synced" is the work queue. No separate outbox table. The migration marks earlier revocations once, so any "revoked in the database, never in the list" is repaired.
- **Compare-and-swap, not locks.** A lock held across the signature (a network call) would block everything. CAS on the encoded list needs no new column because the encoded list changes with every write. Two simultaneous revokes now both land (reproduced: before, success was reported and a bit was missing).
- **Batching.** Several pending revocations for one list are applied with one read-sign-write, which reduces conflicts and signatures.
- **Marking synced one row at a time.** A multi-row `UPDATE` run by two workers locks rows in different orders and deadlocks (reproduced on Postgres).
- **Revocation is permanent.** Code only ever turns bits **on**. Nothing clears a bit.
- **The honest window.** Between steps 1 and 2 (longer if the signer is down), verify-by-id already says `FAILED`, but a verifier reading **only the published list** can still see `OK`. The immediate attempt makes the window short; it does not remove it.

**Where.** `credentials.service.ts` (`deleteCredential`), `status-list.service.ts` (`setRevoked`, `setRevokedBatch`, `applyPendingRevocations`), `status-list-sync.worker.ts`.

## Chapter 6. Reconciliation and alerting

**Context.** Review point 8: the pending marker repairs failed updates, but nothing noticed drift from other causes or a stuck revocation.

**Change**

- **`reconcile()`** (default every 6 h; first pass 60 s after start): for every list, compare the database and the bits, **both ways**.
  - Revoked in the database, bit off: flag and re-apply.
  - Bit on, no revoked credential explains it: log `STATUS_RECONCILE_ALERT` and **never clear it**. A person must look.
- **`alertOnStalePending()`** (every sync tick): if a revocation has waited longer than `STATUS_SYNC_ALERT_AFTER_MS` (default 15 min), log `STATUS_SYNC_ALERT`. It uses `updated_at`, which `deleteCredential` sets when the credential becomes pending.
- Alerts are **log lines** that your log tooling matches on; there is no metrics endpoint.

**Where.** `status-list.service.ts` (`reconcile`, `pendingStats`, `alertOnStalePending`), `status-list-sync.worker.ts`.

## Chapter 7. Publishing the lists

**Context.** Review point 4, building on PR #386.

**Change.** Both public endpoints (the W3C list and the IETF token):

- No login, no cookies, no per-request logging in the service.
- `Cache-Control: max-age=<ttl>`; the list carries `ttl` in milliseconds (W3C), the token carries `ttl` in seconds (IETF), both from `STATUS_LIST_TTL` (default 300).
- A content-derived `ETag`; `If-None-Match` returns `304`.
- A signed token is reused until the list changes or `ttl` passes, so verifier traffic doesn't cost a signature each.
- At the gateway, `access_log off` for that path, because per-fetch logs are exactly the tracking status lists exist to avoid.

**Where.** `credentials.controller.ts`, `status-list.service.ts` (`getStatusListCredentialWithMeta`, `getStatusListToken`), `nginx.conf`.

## Chapter 8. The callers

**Context.** Defect 10.

**Change.** The presentation service (`oid4vp`) now gates on the new fields through `statusOf`: `FAILED` (or the old `revoked: NOK`) rejects; `OK` passes; `NOT_CHECKED` passes **only** if the policy accepted it; anything else rejects. `checks.revocation` reports `NOT_CHECKED` honestly (mdoc, or an accepted unchecked status) instead of a hardcoded `OK`.

**Where.** `oid4vc-service/src/oid4vp/oid4vp.service.ts`.

## Chapter 9. Hardening and cleanup

| Change | Context | Where |
|---|---|---|
| **Reserved SD-JWT claim guard** | Subject claims are spread after the issuer's. A subject claim named `status`, `credentialStatus`, `cnf`, `iss`, `iat`, `vct`, `jti`, `sub` or `exp` would overwrite it, including where to check revocation. The issuer now refuses with `400`. | `credential-format.service.ts` |
| **Client errors stay client errors** | `issueCredential` wrapped every signing failure into a `500`, so the intended `400` never reached the caller (found in the end-to-end run). Signing errors below 500 now pass through. | `credentials.service.ts` |
| **Start-date check** | `verified` also requires the credential to have started (`validFrom`, `issuanceDate` or the JWT `nbf`), allowing `VERIFY_CLOCK_SKEW_SECONDS`. Expiry stays strict so skew never extends a life. | `credentials.service.ts` (`validFromCheck`) |
| **Multibase decode by first character** | New lists are `u` + base64url(gzip). The old format is bare gzip, which always begins `H`, so a leading `u` can only be the label. Anything else fails safely to `NOT_CHECKED`. | `revocation-list.helper.ts` |
| **Old revocation-list service removed** | Nothing called it. It held a second copy of the sequential-counter logic and an un-awaited update. | deleted files |
| **Build fix** | A local unexported `StatusDetail` type broke `nest build` (`TS4053`); `tsc --noEmit` can't see that. Now uses the exported DTO type. | `credentials.service.ts` |

---

# Part 5: One credential's life, with the functions

A walk through the main flows, naming the functions (all in `services/credentials-service/src/credentials` unless noted).

### Issue (`POST /credentials/issue`)
1. `CredentialsController.issueCredentials` → `CredentialsService.issueCredential`.
2. Validate against the schema (credential-schema service); create the credential's DID (identity-service).
3. If status is enabled and the format isn't mdoc: `StatusListService.allocateIndex(issuer)` → `buildCredentialStatus(listId, index)` sets `credential.credentialStatus`; for `ldp_vc`/`jwt_vc_json`, `upgradeToVc2`. Any error here throws.
4. `CredentialFormatService.signInFormat(...)`, passing `statusList: { listId, index }`. For SD-JWT, `signSdJwtVc` writes `status.status_list` and runs the reserved-claim guard.
5. Store the row: `statusListCredential = listId` (internal id) and `statusListIndex = index`.

### Verify (`POST /credentials/verify`, `GET /credentials/:id/verify`)
1. `verifyCredential` routes: string → `verifyEnvelopedCredential`; `VerifiablePresentation` → `verifyPresentation`; otherwise the JSON-LD path.
2. JSON-LD: resolve the issuer DID, find the key, `getSuite`, library verify with the no-op `checkStatus`, replay check.
3. Enveloped: identity-service verifies; SD-JWT builds a `TokenStatusListEntry` from `status.status_list` (falling back to the W3C entry); mdoc is `UNSUPPORTED_FORMAT`.
4. `evaluateStatus` → `checkStatusEntry` per entry → `statusListService.checkBit(listId, index, purpose, verifyList)`; `verifyList` is `verifyStatusListCredential`.
5. Stored `REVOKED` adds `FAILED`; combine; apply the policy; `buildVerifyResult` assembles `verified`, `checks`, `warnings`.

### Revoke (`DELETE /credentials/:id`)
`deleteCredential` → one write → `applyPendingRevocations(listId)` → `setRevokedBatch` (CAS loop) → mark synced. The worker repeats `applyPendingRevocations()` every 60 s.

### Publish
`getStatusListCredential` / `getStatusListToken` (controller) → service wrappers → `StatusListService.getStatusListCredentialWithMeta` / `getStatusListToken`. Both return clean (`repairSignedList`) lists with an `ETag`.

### Background (`StatusListSyncWorker`, started when status is enabled)
- every `STATUS_SYNC_INTERVAL_MS`: `applyPendingRevocations()` then `alertOnStalePending()`
- every `STATUS_RECONCILE_INTERVAL_MS`: `reconcile()`

---

# Part 6: File-by-file reference (all 40 files)

Legend: **PR** = introduced by #386 and kept; **C1** = this work; **both** = the PR's change plus C1's.

## 6.1 `services/credentials-service/src/credentials/`

### `credentials.service.ts` (both; +330/-)
The orchestrator. Change by function:

| Function | Change |
|---|---|
| Fields | `allowUncheckedStatus`, `clockSkewMs()`, `trustedStatusIssuers()`, `verifiedLists` cache; constants `VC_V1`, `VC_V2`, `NOTHING_PROMISED` |
| `issueCredential` | Allocation inside the request; W3C entry; `upgradeToVc2` for `ldp_vc`/`jwt_vc_json`; passes `statusList` to the signer; mdoc takes no position; allocation failure **fails** the request; signing errors below 500 pass through |
| `upgradeToVc2` (new) | Swaps the 1.1 context for the 2.0 one; renames the date fields |
| `verifyCredential` | JSON-LD path: no-op `checkStatus`, status evaluated with the credential's issuer, start-date check |
| `verifyEnvelopedCredential` | Uses the JWT's own `exp`/`nbf`; SD-JWT builds a `TokenStatusListEntry` from `status.status_list`; mdoc `UNSUPPORTED_FORMAT`; start-date check |
| `evaluateStatus` (new) | Combines entries and stored state into one result; applies the policy |
| `checkStatusEntry` (new) | Understands W3C, legacy `RevocationList2020Status` and IETF entries; maps to a local list id or `REMOTE_LIST_NOT_SUPPORTED` |
| `verifyStatusListCredential` (new) | Issuer, dates, signature (cached 60 s), via `repairSignedList` |
| `validFromCheck`, `buildVerifyResult` (new) | Start date with skew; the response |
| `deleteCredential` | Pending marker + timestamp, then immediate apply |
| `getStatusListCredentialWithMeta`, `getStatusListToken` | Thin wrappers; `404` when a list is missing (the token wrapper is the PR's) |
| Types | `StatusDetail` now imported from the DTO |

### `utils/status-list.service.ts` (both; +532/-)
The heart. Every method:

| Method | What it does |
|---|---|
| `publicRef(listId)` / `localListId(ref)` | Internal id ⇄ public URL; `localListId` returns `null` for another host |
| `allocateIndex(issuer)` | Random reserved position, one transaction (Chapter 4) |
| `rotateList` / `doRotateList` | Start a new list unless someone already did; share one in-flight creation per issuer |
| `buildCredentialStatus(listId, index)` | The W3C entry, addressed by URL |
| `checkBit(listId, index, purpose, verifyList?)` | Tri-state read: retrieval, verification, malformed, length, range, then the bit |
| `setRevoked` / `setRevokedBatch` | Set bits with compare-and-swap; skip re-signing if already set; only ever turns bits on |
| `applyPendingRevocations(listId?, limit)` | Group by list, apply, mark synced one row at a time |
| `createNewList(issuer)` | Create a Bitstring list: DID, skeleton, sign, store the **signer's document**, update the issuer row, one transaction |
| `listSkeleton(bitstring, ...)` | Legacy or Bitstring skeleton (with `ttl`); never contains a `proof` key |
| `signList` | Calls the signer and returns **its** document, repaired |
| `getStatusListCredential` / `...WithMeta` | Serve a repaired list; the Meta form adds `ETag` and `ttl` |
| `getStatusListToken` (PR + C1) | Signed `statuslist+jwt`, reused until the list changes or `ttl` passes; adds `etag` |
| `pendingStats`, `alertOnStalePending` | Count and age of unsynced revocations; log `STATUS_SYNC_ALERT` |
| `reconcile` | Two-way comparison; reports stray bits; never clears |

### `utils/status-list-repair.ts` (C1, new)
`repairSignedList(signed)`: turns `[ {}, {proof} ]` into the real proof, and appends the suite context (`Ed25519Signature2020`/`2018`) when the stored copy lacks it. Pure, deterministic, does not mutate its input. Used on the signer's reply, when serving a list, and before verifying one.

### `utils/status-list-sync.worker.ts` (C1, new)
A Nest provider (`OnModuleInit`/`OnModuleDestroy`). When `STATUS_LIST_ENABLED=true` it starts two timers: apply-pending and alert (`STATUS_SYNC_INTERVAL_MS`), and reconcile (`STATUS_RECONCILE_INTERVAL_MS`, first pass at 60 s). `0` turns a job off. Overlap-guarded; timers are `unref`'d. Safe on several replicas: CAS plus idempotent bit setting.

### `utils/status-list-uri.ts` (both, +39)
The one place addresses are built: `publicServiceUrl`, `statusListBaseUrl`, `statusListTokenUri` (the PR's function), `listIdFromTokenUri` (its inverse, used when verifying an SD-JWT). Trims trailing slashes and falls back to the internal base URL.

### `utils/credential-format.service.ts` (both)
- `signInFormat` accepts `statusList`.
- `signSdJwtVc`: builds the `status` claim (explicit `statusList` preferred, the PR's `sdJwtStatusListClaim` as fallback), placed **before** the subject spread so it can't be clobbered; the **reserved-claim collision guard** throws `400`.
- `signJwtVc` (the JWT envelope): accepts VC 2.0 dates (`validFrom`/`validUntil`) alongside the 1.1 names.

### `credentials.controller.ts` (both)
Two public routes: `GET status-list/:id` (W3C list) and `GET status-list/:id/token` (IETF token, the PR's route). Both: `ETag`, `Cache-Control: max-age=<ttl>`, `304` on a matching `If-None-Match` (a small `etagMatches` helper handles weak and multiple tags). Handlers are `(id, res, req?)` so the PR's call shape still works.

### `credentials.module.ts` (C1)
Registers `StatusListSyncWorker`.

### `documents.ts` (C1, +3)
Bundles the **RevocationList2020** JSON-LD context for offline signing and verification of legacy lists and credentials. The W3C `status/v1` context is deliberately **not** bundled: credentials with a status entry are VC 2.0, whose context already defines the terms.

### `dto/verify-response.dto.ts` (C1)
Exported types: `StatusResult`, `StatusDetail` (purpose, result, reason), `VerifyChecks` (adds `validFrom`, `status`, `statusAccepted`, `statusDetails`; `revoked` marked deprecated), `VerifyCredentialResponse` (adds `verified`). The old DTO documented keys (`revoke`, `active`) that never matched the real output.

## 6.2 `services/credentials-service/src/revocation-list/`

| File | Change |
|---|---|
| `revocation-list.helper.ts` (both) | `length` getter (range checks); `encodeMultibase()` (`u` + gzip base64url); `decode` accepts both text forms by checking the first character; the PR's `encodeStatusList()` (LSB-first bits, zlib) |
| `revocation-list.service.ts`, `.spec.ts`, `revocation-list.module.ts` (deleted) | The old, unused implementation (Chapter 9) |
| `revocation-list.helper.spec.ts` (both) | Multibase round trip, label handling, the IETF draft's own example value, bit order |

## 6.3 `services/credentials-service/`: app, schema, migrations, config

| File | Change |
|---|---|
| `src/app.module.ts` | Drops the removed module and service |
| `prisma/schema.prisma` | `VerifiableCredentials.statusListSynced` (default `true`); `RevocationLists.latestListFormat` (default `RevocationList2020`), `latestListLength` (default `100000`); new model `StatusListAllocations (listId, idx)` with a composite primary key. No comments (maintainers' convention) |
| `prisma/migrations/20261120000000_status_list_sync` | Adds `statusListSynced`, then sets it `false` for every already-revoked credential with a position, so the worker re-applies those bits once |
| `prisma/migrations/20261120000100_status_list_random_allocation` | Adds the two list columns and creates `StatusListAllocations` |
| `.env.sample` (PR) | `CREDENTIAL_SERVICE_PUBLIC_URL` with an explanation |
| `README.md` | Rewritten: purpose, API, formats, verify response, reason codes, policy, publishing, configuration, running, database, testing, limits |
| `test/app.e2e-spec.ts` | The verify-by-id expectation updated to the real response shape |

## 6.4 Other services and platform

| File | Change |
|---|---|
| `services/oid4vc-service/src/oid4vp/oid4vp.service.ts` | `statusOf` gate; honest `checks.revocation` (Chapter 8) |
| `services/oid4vc-service/README.md` | Updated verify examples and the new variables |
| `services/identity-service/src/vc/documents.ts` | Bundles the RevocationList2020 context; identity-service does the JSON-LD signing, including of legacy lists |
| `nginx/nginx.conf` | The PR's location (GET only, status-list path only) plus `access_log off` and an accurate comment |
| `docker-compose.yml` (PR) | `CREDENTIAL_SERVICE_PUBLIC_URL` and `STATUS_LIST_TTL` passed to the service |

## 6.5 Documents

| File | Purpose |
|---|---|
| `C1-REVOCATION-PLAN.md` | The plan the manager reviewed: non-technical, no code |
| `C1-TECHNICAL-DESIGN.md` | This guide |

## 6.6 Tests (counts are test cases)

| File | Cases | What it covers |
|---|---|---|
| `credentials.status.spec.ts` | 59 | Tri-state for JWT, SD-JWT (IETF claim and W3C fallback) and mdoc; the policy; stored-state rules; **real Ed25519 JSON-LD signing with the network disabled** (VC 2.0, legacy, a VC 1.1 credential refused by safe mode, tamper); `verifyStatusListCredential` (issuer, dates, skew, cache, array-proof lists); validity dates |
| `credentials.revoke-issue.spec.ts` | 14 | Revoke writes the pending marker and applies; a failed apply still succeeds; issue fails when allocation fails; the VC 2.0 upgrade rules; client signing errors stay 400 |
| `utils/status-list.service.spec.ts` | 64 | Allocation (random, transaction, rotation, legacy), `rotateList`, references, `checkBit` reasons, CAS retry and give-up, batching, pending application, permanence, publishing and token, stale alert, reconciliation, the proof/skeleton fix. Includes the PR's flow test, adapted |
| `utils/status-list.db.spec.ts` | 13 | **Real Postgres** (skipped without `STATUS_DB_TEST_URL`): concurrent revocations, CAS, 200 concurrent allocations, rotation, legacy lists, URL addressing, transaction rollback, two-way reconciliation, stale alert, ETag and token rebuild, `ttl` |
| `utils/status-list-repair.spec.ts` | 10 | Proof array, suite context (2020, 2018, unknown, missing), no mutation |
| `utils/status-list-sync.worker.spec.ts` | 7 | Scheduling, no overlap, off switches |
| `utils/status-list-uri.spec.ts` | 17 | The PR's three tests verbatim, plus the address helpers |
| `utils/credential-format.service.spec.ts` | 49 | The PR's SD-JWT claim tests, plus the collision guard and VC 2.0 JWT dates |
| `credentials.controller.spec.ts` | 22 | The PR's token tests, plus ETag, `304`, headers |
| `app.module.spec.ts` | 1 | Dependency injection resolves, including the worker (unit tests build objects with `new` and would never notice a missing registration) |
| `oid4vc-service/.../oid4vp.service.spec.ts` | 68 | Updated mocks; new: unchecked status rejected, accepted-unchecked reported honestly |

---

# Part 7: Configuration, data model, API

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `STATUS_LIST_ENABLED` | `false` | Master switch |
| `CREDENTIAL_SERVICE_PUBLIC_URL` | falls back to `CREDENTIAL_SERVICE_BASE_URL` | Public HTTPS base verifiers can reach. The fallback is the internal address in the Docker deployment |
| `STATUS_LIST_BASE_URL` | derived from the public URL | Where W3C lists are published |
| `STATUS_LIST_TTL` | `300` | Seconds a verifier may cache (W3C `ttl` in ms, IETF `ttl` in s, `Cache-Control`) |
| `STATUS_LIST_LENGTH` | `131072` | Positions per **new** list |
| `STATUS_LIST_MIN_LENGTH` | `131072` | Shortest Bitstring list a verifier accepts |
| `STATUS_LIST_FILL_LIMIT` | `0.5` | Fraction handed out before a new list starts |
| `STATUS_TRUSTED_ISSUERS` | empty | Extra issuers trusted to publish a credential's list |
| `VERIFY_CLOCK_SKEW_SECONDS` | `300` | Tolerance for start dates |
| `STATUS_SYNC_INTERVAL_MS` | `60000` | Apply pending revocations; `0` off |
| `STATUS_SYNC_ALERT_AFTER_MS` | `900000` | Age at which an unsynced revocation alerts |
| `STATUS_RECONCILE_INTERVAL_MS` | `21600000` | Full comparison; `0` off |
| `ALLOW_UNCHECKED_STATUS` | `false` | Accept a declared status that could not be checked |

## Data model

| Table | Column | Purpose |
|---|---|---|
| `VerifiableCredentials` | `statusListSynced` | `false` while a revoked credential's bit hasn't reached the list; the worker's queue |
| `RevocationLists` | `latestListFormat`, `latestListLength` | Old vs new format; the list's own size |
| `RevocationLists` | `lastCredentialIdx` | **Meaning changed:** from "next position" to "positions handed out from the current list" |
| `StatusListAllocations` | `listId`, `idx` (primary key) | Reserved positions |

## API

| Route | Access | Purpose |
|---|---|---|
| `POST /credentials/issue`, `DELETE /credentials/:id`, `GET /credentials/:id/verify`, `POST /credentials/verify` | gateway-level (the service has no auth of its own) | Issue, revoke, verify |
| `GET /credentials/status-list/:id` | **public** | W3C list |
| `GET /credentials/status-list/:id/token` | **public** | IETF token |

## Reason codes (`statusDetails[].reason`)

| Reason | Result | Meaning |
|---|---|---|
| `REVOKED` | FAILED | Bit on, or stored state revoked |
| `DB_STATE` | OK | No status entry; stored state active |
| `NO_STATUS_ENTRY`, `UNSUPPORTED_FORMAT` | NOT_CHECKED | Issuer promised nothing (accepted with a warning) |
| `STATUS_DISABLED` | NOT_CHECKED | Entry present, feature off |
| `UNSUPPORTED_TYPE` | NOT_CHECKED | Unknown entry type |
| `MALFORMED_VALUE_ERROR` | NOT_CHECKED | Entry fields or list data malformed |
| `STATUS_RETRIEVAL_ERROR` | NOT_CHECKED | List not available |
| `STATUS_VERIFICATION_ERROR` | NOT_CHECKED | List signature, dates, issuer or purpose invalid |
| `STATUS_LIST_LENGTH_ERROR` | NOT_CHECKED | Bitstring list below the minimum |
| `RANGE_ERROR` | NOT_CHECKED | Position outside the list |
| `REMOTE_LIST_NOT_SUPPORTED` | NOT_CHECKED | List on another host |

The W3C names were checked against the spec; `RANGE_ERROR`'s exact wording was available only from a summary of that part of the page.

---

# Part 8: Testing and debugging

## Running the tests

```bash
cd services/credentials-service
yarn install                         # use yarn; npm ci fails on peer dependencies
yarn prisma generate
yarn test                            # unit tests
STATUS_DB_TEST_URL=postgresql://... yarn test status-list.db     # real-Postgres tests
yarn build                           # what the Dockerfile runs. tsc --noEmit is NOT enough
```

`credentials.service.spec.ts` is an integration test that needs the real identity-service (with Vault), credential-schema and PostgreSQL. With them it passes (35 of 36; the PDF test needs `wkhtmltopdf`). Without them 20 tests fail.

## Results on the finished code

| Run | Result |
|---|---|
| credentials-service (with the real services up) | 20 of 20 suites, **418 passed, 0 failed**, 1 skipped |
| oid4vc-service | 283 passed |
| `nest build` | clean in both services; the credentials Docker image builds |
| Migrations | apply cleanly, including to data created by the old code; no drift |
| Scripted end-to-end run | **63 of 63** |

The integration suite is written for the default configuration (status off). With status on, 3 of its tests fail by design: two compare VC 1.1 date fields while status issues VC 2.0, and one reuses a request object the service had already upgraded in place.

## The end-to-end run

Real services, no mocks: identity-service with a real Vault, credential-schema, PostgreSQL, the credentials image built from this branch, and a real nginx container with the branch's location block. Script: `.claude/e2e/e2e.mjs` (untracked).

| Phase | What it does | Result |
|---|---|---|
| Seed with the **old** code | Old image issues a JWT and an SD-JWT with legacy entries; revokes the SD-JWT | 4 / 4 |
| Upgrade | New image starts on the **same database**, migrations apply, checks run | 10 / 10 |
| Full lifecycle | Every format, publishing, revoke, tamper, dates, security, 40 concurrent issues and revokes, a signer outage | 49 / 49 |

Highlights: a credential issued by the old code still verifies; the legacy list stays in its old format after a revoke; the W3C list and the IETF token (opposite bit orders) show the same revocation; tampering with `statusListIndex` breaks the signature; **on every list the set bits equal the revoked credentials exactly**; with the signer down, a revoke succeeds, is recorded as pending, the alert fires, and the worker applies it when the signer returns. At the gateway, both public routes work, writes are refused (`403`), issue and verify are not reachable, and successful fetches leave no access-log line.

## Problems found by running it, and what fixed each

| # | Problem | Cause | Fix |
|---|---|---|---|
| 1 | A test failed only under load | A date taken from the clock made two "identical" lists differ by a millisecond | Fixed date |
| 2 | **Docker image build failed** (`TS4053`) | Unexported local type in a public return type; only `nest build` emits declarations | Use the exported DTO type; always run `nest build` |
| 3 | **No list's signature could verify** | `proof: {}` in the skeleton, and the signer's added suite context not stored | Chapter 2 |
| 4 | A reserved SD-JWT claim returned `500` not `400` | Signing errors were all wrapped | Chapter 9 |
| 5 | Integration suite: 3 failures with status on | The suite assumes VC 1.1 output | Documented; not a product defect |
| 6 | Unit tests could not have caught #3 | They mock the signer | Unit tests now assert the skeleton has no `proof` key and the signer's document is stored |
| 7 | Harness mistakes of mine | Unquoted zsh variable; re-running on revoked data | Corrected; final numbers are from a clean run |

**Not covered:** an external verifier such as walt.id and an HTTPS public URL; a `did:web` issuer (all issuers here are `did:rcw`); more than one replica; load behaviour with large lists; the full registry stack.

## Debugging cheat sheet

| You see | Likely meaning | Look at |
|---|---|---|
| `NOT_CHECKED / STATUS_DISABLED` | Credential has an entry, feature off | `STATUS_LIST_ENABLED` |
| `NOT_CHECKED / STATUS_RETRIEVAL_ERROR` | List row not in this database (another instance's list, or deleted) | `VerifiableCredentials` where `id = <list id>` |
| `NOT_CHECKED / STATUS_VERIFICATION_ERROR` | List issuer isn't the credential's issuer or trusted; dates; or the list's signature | `STATUS_TRUSTED_ISSUERS`; service log for the verify error |
| `NOT_CHECKED / REMOTE_LIST_NOT_SUPPORTED` | The entry's address is another host | Expected; by design |
| `NOT_CHECKED / STATUS_LIST_LENGTH_ERROR` | A Bitstring list shorter than the minimum | `STATUS_LIST_LENGTH` vs `STATUS_LIST_MIN_LENGTH` |
| Revoked in the database, still `OK` from a verifier reading only the list | The list update hasn't landed | `statusListSynced`; log `STATUS_SYNC_ALERT`; is identity-service up? |
| Log `STATUS_RECONCILE_ALERT ... bit(s) set` | A bit nobody can explain | Investigate by hand; never auto-cleared |
| Issuance returns `500 Problem allocating status list index` | No free position could be reserved | Database health; list fill |

---

# Part 9: Security, concurrency, operations

## Security

| Threat | Mitigation |
|---|---|
| Holder edits an unsigned status field to dodge revocation | Status terms are defined by a context, so they're signed; safe mode enforces it; tamper test |
| Forged or stale status list | Issuer, dates, signature and length verified before any bit is read |
| SSRF through a list address | Lists on other hosts are never fetched |
| Fail-open on errors | Every error path is `NOT_CHECKED`; the policy rejects declared-but-unchecked |
| Subject data overwrites the issuer's status claim | Collision guard rejects the request |
| Un-revoking a credential | No code path clears a bit |
| Tracking who checks a credential | Whole-list download; no per-fetch logging; gateway `access_log off`; random positions in lists of at least 131,072 |
| Position reveals issue time | Random allocation |
| Replay of an old token | `exp` = `iat` + 24 h; `ttl` says when to refetch |
| Exposure of issue and revoke | Gateway exposes only `GET /credentials/status-list/*` |
| Excess signing load from public fetches | Signed token reused; `ETag` and `304` |

The service has **no authentication of its own**; protect issue, revoke and verify at the gateway or network.

## Concurrency

| Mechanism | Race | Resolution | Evidence |
|---|---|---|---|
| Position allocation | Two issuers pick the same position | Primary key; loser redraws | 200 concurrent allocations, no duplicates |
| Counter vs reservation | Counter advances, reservation fails | One transaction; rollback | Forced failure leaves the counter unchanged |
| List update | Two revocations overwrite each other | CAS with retry | Removing the CAS made the test fail |
| Mark synced | Two workers deadlock | One row per statement, id order | Deadlock reproduced before the fix |
| First list for an issuer | Many callers each create and sign a list | Shared in-flight creation | About 300 logged errors to near zero |
| Several replicas | Duplicate work | CAS plus idempotent bit setting | By design |

## Operations

**Upgrade.** Run `prisma migrate deploy` (the image does it at start). Old credentials keep their entry and list and still verify and revoke; the old list is never allocated from again; new credentials get the new entry on a new list; earlier revocations are re-applied once. Set `CREDENTIAL_SERVICE_PUBLIC_URL` to the public HTTPS origin and expose the nginx location.

**Rollback.** The migrations are additive, so old code runs on the new schema. But after new-format credentials exist, old code would allocate sequential positions from a list that also has randomly reserved ones, and they can collide. Don't roll back after issuing new-format credentials without first retiring the current lists.

**Monitoring.** Alert on log lines: `STATUS_SYNC_ALERT` (a revocation waited too long), `STATUS_RECONCILE_ALERT` (a list is missing or a bit is unexplained), and `Could not apply N pending revocation(s)` (the list update is failing; the worker keeps retrying).

---

# Part 10: Limits, and the manager's review points

## Known limits

- **Remote lists aren't fetched.** A credential whose list lives on another server reports `NOT_CHECKED`.
- **VC 2.0 upgrade changes the credential's shape.** Check each schema's context.
- **JWT VC keeps the nested `vc` claim shape**, carrying 2.0 content; it is not the newer form where the credential is the whole token.
- **The IETF Token Status List is a draft.** The encoding is tested against the draft's own example, but the draft can change. One bit per entry; no CBOR form.
- **mdoc is not covered.**
- **The no-entry rule** (Chapter 1) is a judgement call.
- **Alerts are log lines**, not metrics.
- **`updated_at` is the staleness clock.** Another update to a revoked, unsynced row resets its apparent age; rare, but it can delay an alert.
- **A signing failure after allocation leaves a reserved but unused position.** Harmless; it only uses a slot.
- **Per-replica caches** (verified lists, signed tokens). Correct, but each replica pays its first check; the `ETag` is content-derived so replicas agree.
- **External verifiers need to resolve the issuer.** Issuers here are `did:rcw`, which resolves only inside Sunbird RC. As the maintainers advised on #381, use a `did:web` issuer for external verification.
- **`issueCredential` mutates the request object it receives** (it already set `id` and dates; it now may also upgrade the context). HTTP callers get a fresh object, but in-process callers and tests that reuse one will see it change.
- Reconciliation is linear in list length (131,072 positions) every six hours by default. Existing lists keep their original size; `STATUS_LIST_LENGTH` applies to new lists only.

## The manager's review points, and where each is met

| # | Point | Status | Met by |
|---|---|---|---|
| 1 | Format per credential type; SD-JWT uses the IETF token | Done | Chapter 3; PR #386 |
| 2 | VC 1.1 vs 2.0; state the exact context | Done | Chapter 3: issued as VC 2.0, context `https://www.w3.org/ns/credentials/v2` |
| 3 | Verify the list; spec error names | Done | Chapter 2 |
| 4 | Public URL, `Cache-Control` with `ttl`, `ETag`, no tracking | Done | Chapter 7 |
| 5 | Fetch external lists with safeguards | **Set aside** by the product owner | Chapter 2 records why and what a future design needs |
| 6 | Revocation can't be undone | Done | Chapter 5 |
| 7 | Split the release | **Set aside** by the product owner | Everything ships together |
| 8 | Two-way reconciliation with an alert | Done | Chapter 6 |
| 9 | Counter and reservation in one transaction | Done | Chapter 4 |
| 10 | The list decides; stored state only stricter | Done, with one judgement call | Chapter 1 |
| 11 | Verdict checks `validFrom` with skew | Done | Chapter 9 |
| 12 | mdoc: IETF token or keep `NOT_CHECKED` | Done (kept `NOT_CHECKED`) | Chapter 3 |

## Extending this

- **Suspension (C2).** Use a **separate list** with `statusPurpose: suspension` and its own bits, never the revocation list. The pieces are ready: `statusPurpose` on entries, multiple entries per credential (`evaluateStatus` already combines several), purpose-aware `checkBit`, and the CAS update path. Bits in a suspension list may go both ways; revocation bits never do.
- **Fetching other issuers' lists.** `checkStatusEntry` is where a remote branch would go (today it returns `REMOTE_LIST_NOT_SUPPORTED`). It needs HTTPS only, trusted issuers only, no private addresses, size and time limits, and caching, and `verifyStatusListCredential` already checks issuer, dates and signature.
- **mdoc status.** Needs the reference inside the signed mdoc and the CBOR token form.
