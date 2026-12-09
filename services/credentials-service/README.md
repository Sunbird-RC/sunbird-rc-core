# Credentials Service

A [NestJS](https://nestjs.com) service that issues, stores, verifies and revokes **verifiable credentials** (VCs) for Sunbird RC. It is one of the "v2" services next to `identity-service` (DIDs and signing) and `credential-schema` (schemas and templates).

- [What it does](#what-it-does)
- [How it fits in](#how-it-fits-in)
- [API](#api)
- [Issuing credentials](#issuing-credentials)
- [Verifying credentials](#verifying-credentials)
- [Credential status (revocation)](#credential-status-revocation)
- [Configuration](#configuration)
- [Running locally](#running-locally)
- [Database](#database)
- [Testing](#testing)
- [Project layout](#project-layout)
- [Limitations](#limitations)

## What it does

| Capability | Summary |
|---|---|
| **Issue** | Validates a credential against its schema, gives it a DID, signs it and stores it. Four formats: JSON-LD (`ldp_vc`), JWT (`jwt_vc_json`), SD-JWT (`vc+sd-jwt`) and ISO mdoc (`mso_mdoc`). |
| **Verify** | Checks the signature, expiry and revocation status, and returns one verdict (`verified`) with the details. |
| **Revoke, suspend, reinstate** | Records each change with a reason code and publishes it to signed status lists. |
| **Status lists** | Maintains W3C Bitstring Status Lists, so any verifier can check revocation without calling the issuer. |
| **Search and fetch** | Look credentials up by tag, issuer, subject or id. |
| **Render** | Return a credential as JSON, PDF, HTML, plain text or a QR code. |

## How it fits in

```
 registry (Java) / oid4vc-service / apps
              |
              v
      credentials-service  ------>  identity-service   (create DIDs, sign, verify; keys in Vault)
              |             \
              |              ---->  credential-schema  (schemas, rendering templates)
              v
         PostgreSQL         (credentials and status lists)
```

- **identity-service** creates the credential's DID, signs it, and resolves issuer DIDs when verifying.
- **credential-schema** supplies the schema a credential is validated against and the templates used for PDF/HTML.
- **PostgreSQL** (through [Prisma](https://www.prisma.io)) stores credentials, status lists and allocation records.
- The Java registry and `oid4vc-service` call this service's HTTP API. `oid4vc-service` uses it to issue credentials for wallet offers and to verify presented credentials.

## API

Interactive documentation (Swagger) is served at `/api` when the service is running.

| Method and path | Purpose |
|---|---|
| `GET /health` | Health of the database, identity-service and credential-schema |
| `POST /credentials/issue` | Issue a credential |
| `GET /credentials/:id` | Fetch a credential. The `Accept` header picks the output: `application/json` (default), `application/pdf` and `text/html` (need a `templateid` or `template` header), `text/plain`, `image/svg+xml` (QR code) |
| `GET /credentials?tags=a,b&page=1&limit=10` | List credentials having any of the tags |
| `POST /credentials/search?page=1&limit=10` | Find credentials by `issuer.id` and/or fields of the credential subject (JSON body) |
| `DELETE /credentials/:id` | Revoke a credential (older route; history records the reason code `UNSPECIFIED`) |
| `POST /credentials/:id/revoke` | Revoke. Body `{ reasonCode, note? }` |
| `POST /credentials/:id/suspend` | Suspend an `ISSUED` credential. Body `{ reasonCode, note? }` |
| `POST /credentials/:id/reinstate` | Reinstate a `SUSPENDED` credential. Body `{ reasonCode, note? }`. A revoked credential is refused (409) |
| `GET /credentials/status-reasons` | The reason codes a caller may use, per action, with a label and description for display. `?action=revoke\|suspend\|reinstate` narrows it |
| `GET /credentials/:id/status-history` | Every status change: action, from, to, reason code, note, time. Oldest first |
| `GET /credentials/:id/verify` | Verify a stored credential (the stored state is used as well) |
| `POST /credentials/verify` | Verify a credential or presentation sent in the body |
| `GET /credentials/status-list/:id` | The signed status list credential (W3C). Public, no login, cacheable (`Cache-Control`, `ETag`) |
| `GET /credentials/status-list/:id/token` | The same list as an IETF Token Status List token (`statuslist+jwt`). Public, cacheable |
| `GET /credentials/revocation-list?issuerId=...` | Credentials an issuer has revoked (database listing) |

## Issuing credentials

`POST /credentials/issue` takes:

| Field | Required | Meaning |
|---|---|---|
| `credential` | yes | The credential to issue (issuer, subject, `@context`, ...) |
| `credentialSchemaId` | yes | DID of the schema it must satisfy |
| `credentialSchemaVersion` | yes | Schema version |
| `tags` | no | Free labels, used for listing |
| `method` | no | DID method for the credential's id (default decided by identity-service) |
| `format` | no | `ldp_vc` (default), `jwt_vc_json`, `vc+sd-jwt` or `mso_mdoc` |

Format-specific options:

| Format | Extra fields |
|---|---|
| `vc+sd-jwt` | `disclosable` (claims the holder may hide), `vct` (credential type), `holderJwk` or `holderKid` (key binding) |
| `mso_mdoc` | `docType`, `namespaces`, `holderJwk` |

A `credentialSubject` field with a name the service sets itself (`iss`, `iat`, `vct`, `jti`, `_sd`, `_sd_alg`, and `sub`, `exp`, `credentialStatus`, `status`, `cnf` when present) is refused with 400 for `vc+sd-jwt`.

Steps: validate against the schema, create the credential's DID, reserve a status list position (when status is enabled), sign through identity-service, store, and return the result. For `ldp_vc` the response holds the signed JSON-LD credential. For the other formats `credential` is the compact string, ready for a wallet.

With the status list on, a JSON-LD (`ldp_vc`) credential **must be VC Data Model 2.0**. The standard status entry (Bitstring Status List) is defined only in the 2.0 context, and JSON-LD signing fails on terms that are not defined. The service never rewrites a credential on its own:

| Request | Result |
|---|---|
| `ldp_vc`, already VC 2.0 (the 2.0 context is in `@context`) | Issued as sent |
| `ldp_vc`, VC 1.1 or no context | **Refused with a 400** that says to send VC 2.0 or ask the operator to set `STATUS_LIST_CREDENTIAL_VERSION=2.0`. Nothing is reserved or signed. |
| `ldp_vc`, VC 1.1, with `STATUS_LIST_CREDENTIAL_VERSION=2.0` set | Converted: the 2.0 context replaces the 1.1 one, and `issuanceDate` / `expirationDate` become `validFrom` / `validUntil` |
| `jwt_vc_json` | Keeps the version the caller sent, with its `issuanceDate` / `expirationDate`: a JWT is not JSON-LD processed, so the status entry needs no conversion |
| SD-JWT VC | Unchanged. It has its own data model and carries an IETF status reference instead. |
| mdoc | Carries no status |
| Status list off | Nothing changes |

`STATUS_LIST_CREDENTIAL_VERSION` is set by the operator who runs the deployment, once, for every caller. Only the value `2.0` has an effect. Callers that still send VC 1.1 JSON-LD, such as oid4vc-service for `ldp_vc`, need it set (or need to send VC 2.0) before the status list is turned on.

## Verifying credentials

`POST /credentials/verify` accepts `{ "verifiableCredential": ..., "options": { "challenge": "...", "domain": "..." } }`. The `options` are only needed for presentations that must be bound to a request. Verifiable presentations (JsonWebSignature2020) are supported, as are all four credential formats. A presentation returns only `{ "checks": [{ "proof": "OK" }] }` (plus `replay` when sent), with no `verified` or status fields: verify each embedded credential separately. On an internal error the response is `{ "errors": [...] }`.

Response:

```json
{
  "verified": true,
  "status": "ISSUED",
  "checks": [{
    "proof": "OK",
    "expired": "OK",
    "validFrom": "OK",
    "revoked": "OK",
    "suspended": "OK",
    "statusPolicy": "OK"
  }],
  "statusCheck": {
    "result": "OK",
    "accepted": true,
    "details": [{ "purpose": "revocation", "result": "OK" }]
  }
}
```

| Field | Meaning |
|---|---|
| `verified` | The final verdict. True only when the signature is valid (and `challenge` / `domain` match when sent), the credential has not expired and is already valid, and the status is accepted by the policy. |
| `status` (top level) | The stored lifecycle state (`ISSUED`, `SUSPENDED`, `REVOKED`). Present only for `GET /credentials/:id/verify`. |
| `checks[0].proof` | `OK` or `NOK` |
| `checks[0].expired` | `OK`, or `NOK` when expired (JWT `exp`, `validUntil` or `expirationDate`) |
| `checks[0].validFrom` | `OK`, or `NOK` when not valid yet (JWT `nbf`, `validFrom` or `issuanceDate`), allowing `VERIFY_CLOCK_SKEW_SECONDS` |
| `checks[0].replay` | Present only when `challenge` or `domain` were sent |
| `checks[0].revoked` | `OK` or `NOK`. Omitted when revocation could not be determined. |
| `checks[0].suspended` | `OK` or `NOK`. Present only when a suspension entry was checked or the stored state is `SUSPENDED`. |
| `checks[0].statusPolicy` | `OK` when the verification policy accepts the status, `NOK` when it rejects it (see below). Always present. |
| `statusCheck.result` | What the status check found: `OK`, `FAILED` or `NOT_CHECKED` (see below) |
| `statusCheck.accepted` | Whether the policy accepts that result (the same decision as `checks[0].statusPolicy`) |
| `statusCheck.details` | One entry per status purpose, with a `reason` when relevant |
| `warnings` | Present only when something was not checked, for example "status not checked: NO_STATUS_ENTRY" |

Every value inside `checks[0]` is the string `OK` or `NOK`, as in v2.1.1, so a client that reads `checks` and expects `OK` everywhere (the Java registry does) keeps working. The status detail sits next to `checks`, not inside it.

## Credential status (revocation)

### How it works

Every credential can carry a reference saying "my revocation flag is at position N of list L". The list is a long row of bits, published as a signed credential. Revoking a credential switches its bit on. A verifier reads that one position, so the issuer never learns which credential was checked.

| Credential format | Status reference inside the credential | The list |
|---|---|---|
| JSON-LD (`ldp_vc`) | `credentialStatus`: a W3C `BitstringStatusListEntry`. The credential is VC 2.0. | W3C Bitstring Status List credential |
| JWT VC (`jwt_vc_json`) | the same, inside the `vc` claim | the same |
| SD-JWT VC (`vc+sd-jwt`) | `status.status_list = { idx, uri }` (IETF Token Status List), plain text, never selectively disclosable. The W3C `credentialStatus` is kept as well, for verifiers of earlier credentials. | IETF Token Status List token, built from the same list |
| mdoc (`mso_mdoc`) | none | none: reports `NOT_CHECKED` and takes no list position |

Lists created by earlier versions (**RevocationList2020**) are still read and revoked, but never used for new credentials.

The W3C entry:

```json
"credentialStatus": {
  "id": "https://host/credentials/status-list/<listId>#4172",
  "type": "BitstringStatusListEntry",
  "statusPurpose": "revocation",
  "statusListIndex": "4172",
  "statusListCredential": "https://host/credentials/status-list/<listId>"
}
```

The IETF reference in an SD-JWT VC:

```json
"status": { "status_list": { "idx": 4172, "uri": "https://host/credentials/status-list/<listId>/token" } }
```

### Results

| Result | Meaning |
|---|---|
| `OK` | Checked: not revoked |
| `FAILED` | Checked: revoked (the bit is on, or the stored state is `REVOKED`) |
| `NOT_CHECKED` | Could not tell. **Never reported as valid.** |

If a credential has a status entry, **the list decides**. The stored state (verify by id) can only make the result stricter (`REVOKED` gives `FAILED`). It never turns an unchecked status into `OK`.

One exception: with `STATUS_LIST_ENABLED=false` the lists are not read at all, so a credential this service stored (verify by id) is decided by its stored state: `OK` (reason `DB_STATE`) when active, `FAILED` when revoked or suspended. This keeps credentials issued while the lists were on verifiable after switching them off.

If a credential has **no** status entry, the stored state is the status, because this service records revocations itself: verifying by id gives `OK` (reason `DB_STATE`) for an active credential and `FAILED` for a revoked one. A credential presented without a stored record is `NOT_CHECKED`.

`statusCheck.details[].reason` explains each case. The W3C Bitstring Status List error names are used where the spec defines one:

| Reason | Result | Meaning |
|---|---|---|
| `REVOKED` | FAILED | The bit is on, or the stored state is revoked |
| `DB_STATE` | OK | The stored state decided and says the credential is active: it has no status entry, the status lists are off, or (for suspension) the stored state is authoritative |
| `STATUS_RETRIEVAL_ERROR` | NOT_CHECKED | The list could not be fetched (not found here, or a database error) |
| `STATUS_VERIFICATION_ERROR` | NOT_CHECKED | The list itself cannot be trusted: wrong issuer, outside its validity dates, bad signature, or published for another purpose |
| `STATUS_LIST_LENGTH_ERROR` | NOT_CHECKED | A Bitstring list shorter than the minimum (`STATUS_LIST_MIN_LENGTH`, 131,072) |
| `MALFORMED_VALUE_ERROR` | NOT_CHECKED | The entry is incomplete or the list cannot be read |
| `RANGE_ERROR` | NOT_CHECKED | The position is outside the list |
| `NO_STATUS_ENTRY` | NOT_CHECKED | The credential has no status entry |
| `UNSUPPORTED_FORMAT` | NOT_CHECKED | The format (mdoc) has no status mechanism |
| `STATUS_DISABLED` | NOT_CHECKED | The credential has an entry, `STATUS_LIST_ENABLED` is off, and there is no stored record to decide (a credential sent in the body) |
| `UNSUPPORTED_TYPE` | NOT_CHECKED | The entry is of a type this service does not know |
| `REMOTE_LIST_NOT_SUPPORTED` | NOT_CHECKED | The address is outside this service and the list is not here (a list is found by its id, so the host in the address does not matter) |

### The verification policy

| Situation | Default |
|---|---|
| `OK` | Accept |
| `FAILED` | Reject |
| `NOT_CHECKED` because the issuer promised nothing (`NO_STATUS_ENTRY`, `UNSUPPORTED_FORMAT`) | Accept, with a warning |
| `NOT_CHECKED` because the credential declared a status that could not be checked | **Reject** |

Set `ALLOW_UNCHECKED_STATUS=true` to accept the last case as well. It is still reported as `NOT_CHECKED`.

### The list itself is verified first

Before a list's bits are believed, the verifier checks that:

- the list was published by the **credential's own issuer**, or by an issuer in `STATUS_TRUSTED_ISSUERS`
- the list is **within its validity dates** (`validFrom` / `validUntil`, or `issuanceDate` / `expirationDate` for older lists), allowing the clock skew
- the list's **signature** is valid
- a Bitstring list is **at least the minimum length**, and was published for the entry's purpose

Any failure gives `NOT_CHECKED`. A verified list is remembered for a minute, keyed by its exact content, so a revocation is noticed at once.

### Publishing the lists

Status lists are public so any verifier can check revocation.

- **No login.** The service has no authentication of its own. The gateway (`nginx/nginx.conf`) exposes exactly `GET /credentials/status-list/` and nothing else under `/credentials/`.
- **Cacheable.** `Cache-Control: max-age=<ttl>` and an `ETag` that changes whenever the list changes. A request with a matching `If-None-Match` gets `304 Not Modified`. A suspension list has no token route (404).
- **`ttl`.** The W3C list carries `ttl` in **milliseconds**, the IETF token in **seconds**, both from `STATUS_LIST_TTL` (default 300 s). A revocation reaches verifiers within that time.
- **No tracking.** Nothing records who fetches a list: the routes do not log requests, and the gateway location has `access_log off`.
- **IETF token.** `typ: statuslist+jwt`, signed by the list issuer. Payload: `iss`, `sub` (the token URL, equal to the credential's `uri`), `iat`, `exp` (24 h), `ttl`, and `status_list = { bits: 2, lst }`: two bits per credential, 0 valid, 1 invalid (revoked), 2 suspended, built from the revocation list plus the database's suspended rows. `lst` is zlib-compressed, base64url, with the least significant bit first. A signed token is reused until the list changes or its `ttl` passes.

### Revoking

`DELETE /credentials/:id`:

1. The credential is marked `REVOKED` and `statusListSynced=false` (with the time) in one database write. Verifying by id says `FAILED` from this moment.
2. The service updates the status list immediately. All revocations waiting for that list are applied with one signature.
3. If that fails, the revocation stands and a background worker retries until the list shows it, then sets `statusListSynced=true`.

Until the list is updated, a verifier reading **only the published list** may still see the credential as valid. Verifying by id already says `FAILED`.

**Revocation is permanent.** Nothing in this service turns a revocation bit off. Two writers updating one list at once cannot overwrite each other: a list update is only accepted if the list is unchanged since it was read, otherwise it is redone on the newer list.

### Suspension and reinstatement

A suspended credential is paused, not cancelled. Each issuer has a second list with `statusPurpose: suspension`, and each new credential carries two entries in `credentialStatus`: revocation first, suspension second. Suspension bits can return to 0; revocation bits cannot. Keeping them in separate lists means reinstating can never undo a revocation.

| Operation | Allowed from | Result |
|---|---|---|
| `suspend` | `ISSUED` | `SUSPENDED`. Verify: `FAILED`, reason `SUSPENDED`, `suspended: NOK`, `revoked: OK` |
| `reinstate` | `SUSPENDED` | `ISSUED`. The same credential verifies again |
| `revoke` | any state (an already revoked credential: no change, no new history entry) | `REVOKED`, permanent. Suspend and reinstate are then refused (409) |

A revoke reads the status and changes it in one transaction, and only while the status is still the one it read. If a suspend or another revoke gets in first, it reads again and retries (3 tries, then 409), so every history entry names the status that was really replaced and a revoke made twice at once leaves one entry.

- `reasonCode` is required and must be an active code for that action (400 otherwise, and the message lists them). `note` is optional free text up to 500 characters; do not enter personal data. Both are trimmed, and a blank `note` is stored as empty. Each change is stored in `CredentialStatusEvents` in the same transaction as the state change.

The codes live in the `StatusReasons` table, not in the code. The migration seeds the ones below; the front end reads the current list from `GET /credentials/status-reasons`. To add a code, insert a row. To retire one, set `active` to false: it is refused at once, and history rows that used it keep it (there is no foreign key). `sortOrder` sets the display order. No deployment is needed.

| Action | Seeded `reasonCode` values |
|---|---|
| `revoke` | `ISSUED_IN_ERROR`, `FRAUD`, `CREDENTIAL_LOST_OR_STOLEN`, `HOLDER_REQUEST`, `NO_LONGER_ELIGIBLE`, `OTHER` |
| `suspend` | `UNDER_INVESTIGATION`, `HOLDER_REQUEST`, `PENDING_DOCUMENTS`, `ADMINISTRATIVE_HOLD`, `OTHER` |
| `reinstate` | `INVESTIGATION_CLEARED`, `ISSUE_RESOLVED`, `HOLDER_REQUEST`, `SUSPENDED_IN_ERROR`, `OTHER` |


| Route | Success response | Errors |
|---|---|---|
| `POST /credentials/:id/revoke`, `/suspend`, `/reinstate` | `{ id, status, previousStatus, action, reasonCode, note }` | 400 `reasonCode` missing, unknown or inactive for the action, or `note` too long or not text. 404 unknown id. 409 for suspend and reinstate: the credential is revoked, is not in the required state, has no suspension entry (suspend), or changed during the request. |
| `GET /credentials/:id/status-history` | Array, oldest first: `{ id, credentialId, action, fromStatus, toStatus, reasonCode, note, createdAt }` | 404 unknown id |
| `GET /credentials/status-reasons[?action=]` | `{ "REVOKE": [{ code, label, description }], "SUSPEND": [...], "REINSTATE": [...] }`, active codes only, in `sortOrder` | 400 for any other `action` |

- The old `DELETE /credentials/:id` route takes no reason; its history entry uses `UNSPECIFIED`, which is not in `StatusReasons` and cannot be sent to the new routes. The history has no "who" field: the service has no authentication and stores no actor.
- Two requests racing cannot both succeed: the state change only applies if the credential is still in the state that was checked (the loser gets 409).
- The suspension list is updated straight away and retried by the sync worker, like revocation. The database state counts immediately when verifying by id. The reconcile job repairs a suspension list in both directions.
- A credential issued before suspension existed, an mdoc, or any credential issued while `STATUS_SUSPENSION_ENABLED=false` or `STATUS_LIST_ENABLED=false` has no suspension entry. The entry is signed into the credential and cannot be added later. Suspending it returns 409; revoke and reissue instead.
- A suspension list is public like a revocation list but has no `/token` (its single bit would read as "invalid", so a suspension would look revoked). The `/token` of a revocation list is a 2-bit token that also shows suspension (value 2), read from the database. SD-JWT carries both in `status.status_list`, and the suspension entry also appears in the plain-text `credentialStatus`. Verify by id lets the stored state decide suspension both ways.

### Keeping the database and the lists in step

The background worker (only when `STATUS_LIST_ENABLED=true`) runs two jobs:

- **Sync** (every `STATUS_SYNC_INTERVAL_MS`): applies revocations and suspension changes that have not reached their list, and logs an error line starting `STATUS_SYNC_ALERT` when one has waited longer than `STATUS_SYNC_ALERT_AFTER_MS` (default 15 minutes). Alert on that log line.
- **Reconciliation** (every `STATUS_RECONCILE_INTERVAL_MS`, first pass a minute after start): compares the database with every list, in both directions.
  - revocation lists: revoked in the database but the bit is off: set again. Bit on but no revoked credential in the database: logged as `STATUS_RECONCILE_ALERT`, and **never cleared**
  - suspension lists: the database wins in both directions (a bit is set or cleared to match the stored state)

### Positions are random

Positions are chosen at random and reserved in the `StatusListAllocations` table, so two credentials never share one and a position does not reveal when a credential was issued. Taking a slot (the counter) and reserving the position happen in **one database transaction**, so a failure cannot use up a slot without a position. A list is retired when `STATUS_LIST_FILL_LIMIT` of it has been handed out, and a new list is started. Issuance **fails** (500, `Problem allocating status list index`) if a position cannot be reserved, rather than issuing a credential that cannot be revoked. A position is reserved before signing, so if signing or storing fails it is given back (the reservation and the count) and does not use up the list. A position that a stored credential already holds is never given back, so a failed insert that was in fact committed cannot cause two credentials to share a position. If giving it back fails, the position stays used and a warning is logged.

### Upgrading from RevocationList2020

Run the migrations (`prisma migrate deploy`). Nothing else is required.

| Migration | Effect |
|---|---|
| `status_list_sync` | Adds `statusListSynced` (default true). Marks credentials already `REVOKED` that have a list position as not synced, so the worker re-applies them once |
| `status_list_random_allocation` | Adds `latestListFormat` (default `RevocationList2020`) and `latestListLength` (default 100000) to `RevocationLists`. Creates `StatusListAllocations` |
| `status_suspension` | Adds `SUSPENDED` to `VCStatus` and the suspension columns. Makes `RevocationLists` unique per `(issuer, purpose)`. Creates `CredentialStatusEvents` and `StatusReasons` (seeded) |
| `status_events_seq` | Adds `CredentialStatusEvents.seq`, which orders changes made in the same millisecond |
| `status_indexes` | Indexes on `VerifiableCredentials` for the sync worker (`statusListSynced`, `suspensionListSynced`) and for the lookups by list (`statusListCredential` + `status`, `suspensionListCredential`) |

- New credentials get the new entry, and the issuer's next allocation starts a new Bitstring list.
- JSON-LD and JWT credentials issued with a status entry are now VC 2.0 (see Issuing). Earlier credentials stay as they were.
- Old credentials keep their entry and list. They still verify and can still be revoked. They cannot be suspended: they have no suspension entry, and one cannot be added to a signed credential.
- Credentials already `REVOKED` in the database are re-applied to their lists once, which repairs any earlier case where the list was never updated.
- Verification now **also** checks the list's signature, issuer and dates. A legacy list whose signature cannot be verified turns its credentials `NOT_CHECKED`, and so rejected by default.

## Configuration

Environment variables. `DATABASE_URL`, `IDENTITY_BASE_URL` and `SCHEMA_BASE_URL` are required; every other variable has the default shown, so none of the status variables needs to be set unless you want to change it:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | PostgreSQL connection string |
| `IDENTITY_BASE_URL` | required | identity-service base URL |
| `SCHEMA_BASE_URL` | required | credential-schema service base URL |
| `PORT` | `3000` | HTTP port |
| `CREDENTIAL_SERVICE_BASE_URL` | none | Base URL of this service. Used for the verify link inside QR codes, and as the fallback for the public URL below. In the Docker deployment it is the internal address. |
| `CREDENTIAL_SERVICE_PUBLIC_URL` | none (the SD-JWT token address falls back to the variable above) | Public **HTTPS** base URL reachable by external verifiers. Sets the W3C list address and the SD-JWT `status.status_list.uri`. Without it and without `CREDENTIAL_SERVICE_BASE_URL`, issuing an SD-JWT with a status fails. Set it in any real deployment. |
| `QR_TYPE` | link | `W3C_VC` puts the whole credential in the QR code. Anything else puts a link to `/credentials/:id/verify`. |
| `STATUS_LIST_ENABLED` | `false` | Embed a status entry when issuing and check it when verifying |
| `STATUS_SUSPENSION_ENABLED` | `true` | Give every new credential a suspension entry. `false`: one entry, no suspension. Only has an effect when `STATUS_LIST_ENABLED=true` |
| `STATUS_LIST_CREDENTIAL_VERSION` | none | `2.0` converts a VC 1.1 JSON-LD request to VC 2.0 when the status list is on. Unset, such a request is refused (see Issuing). Only has an effect when `STATUS_LIST_ENABLED=true`. |
| `STATUS_LIST_BASE_URL` | `<CREDENTIAL_SERVICE_PUBLIC_URL>/credentials/status-list` when that is set | Where W3C status lists are published, used as given (the `CREDENTIAL_SERVICE_BASE_URL` fallback does not apply). With neither, the entry holds the list id, and only this service can resolve it. |
| `STATUS_LIST_LENGTH` | `131072` | Positions per list (the W3C minimum). Applies to new lists only. |
| `STATUS_LIST_MIN_LENGTH` | `131072` | Shortest Bitstring list a verifier accepts |
| `STATUS_LIST_FILL_LIMIT` | `0.5` | Fraction of a list handed out before a new one starts |
| `STATUS_LIST_TTL` | `300` | Seconds a verifier may cache a list. Published as the W3C `ttl` (in ms), the IETF `ttl` (in s) and `Cache-Control: max-age`. `0` is allowed (the token is then not reused); an invalid or negative value gives 300. |
| `STATUS_TRUSTED_ISSUERS` | none | Comma-separated DIDs trusted to publish a status list for another issuer's credentials |
| `STATUS_SYNC_INTERVAL_MS` | `60000` | How often pending revocations are applied. `0` turns it off. |
| `STATUS_SYNC_ALERT_AFTER_MS` | `900000` | A revocation waiting longer than this raises `STATUS_SYNC_ALERT` |
| `STATUS_RECONCILE_INTERVAL_MS` | `21600000` | How often the full comparison runs (6 hours). `0` turns it off. |
| `ALLOW_UNCHECKED_STATUS` | `false` | Accept credentials whose declared status could not be checked |
| `VERIFY_CLOCK_SKEW_SECONDS` | `300` | Allowed difference between this server's clock and a credential's or list's dates |
| `SHADOW_DATABASE_URL` | none | Only for `prisma migrate dev` (creating migrations) |

`ENABLE_AUTH` and `JWKS_URI` appear in the compose files but this service does not read them. See [Limitations](#limitations).

In the Docker deployment, set variables in the root `.env` (copied from `.env.example`, which does not list the status variables). The root `docker-compose.yml` passes `STATUS_LIST_ENABLED`, `STATUS_LIST_TTL`, `CREDENTIAL_SERVICE_PUBLIC_URL`, `STATUS_SUSPENSION_ENABLED`, `STATUS_LIST_BASE_URL`, `STATUS_TRUSTED_ISSUERS` and `ALLOW_UNCHECKED_STATUS` to the service; any other variable above must be added to its `environment:` block to take effect. To turn status lists on, set `STATUS_LIST_ENABLED=true` and `CREDENTIAL_SERVICE_PUBLIC_URL`.

## Running locally

Prerequisites: Node 20, yarn, PostgreSQL, and running instances of identity-service (with Vault) and credential-schema.

```bash
yarn install
export DATABASE_URL=postgres://postgres:postgres@localhost:5432/credentials
export IDENTITY_BASE_URL=http://localhost:3332
export SCHEMA_BASE_URL=http://localhost:3333

yarn prisma generate        # builds the database client
yarn prisma migrate deploy  # creates/updates the tables
yarn start:dev              # http://localhost:3000, docs at /api
```

Use **yarn**: the lockfile is `yarn.lock`, and `npm ci` fails on peer-dependency conflicts. Use `yarn prisma ...` so the project's pinned Prisma (4.8.1) runs.

Other scripts: `yarn start` (once), `yarn build`, `yarn start:prod`, and `yarn start:migrate:prod` (applies migrations, then starts, as the Docker image does).

**Docker.** `make docker` builds the image `ghcr.io/sunbird-rc/sunbird-rc-credentials-service`. In the repository's main `docker-compose.yml` the service is called `credential`.

## Database

Schema: `prisma/schema.prisma`. History: `prisma/migrations/`.

| Table | Contents |
|---|---|
| `VerifiableCredentials` | Issued credentials, and the signed status lists themselves |
| `RevocationLists` | Per issuer and purpose (`revocation`, `suspension`): the current status list, its format and size, and how many positions are used |
| `StatusListAllocations` | Reserved `(list, position)` pairs |
| `CredentialStatusEvents` | Status history: `credentialId`, `action`, `fromStatus`, `toStatus`, `reasonCode`, `note`, `createdAt`, and `seq` (insertion order, breaks ties) |
| `StatusReasons` | Reason codes per action: `action`, `code`, `label`, `description`, `active`, `sortOrder` |

Key columns on `VerifiableCredentials`: `status` (`PENDING`, `ISSUED`, `SUSPENDED`, `REVOKED`), `format`, `statusListCredential` / `statusListIndex` / `statusListSynced` (where its revocation flag is; `statusListSynced` is false while a revocation has not reached the published list), and `suspensionListCredential` / `suspensionListIndex` / `suspensionListSynced` (the same for suspension).

```bash
yarn prisma migrate deploy    # apply migrations (production)
yarn prisma migrate dev       # create a migration after editing the schema
```

Do not edit a migration that has been applied anywhere real. Prisma checks its checksum.

`prisma/schema.prisma.mongo` is an alternative schema for MongoDB. It is not maintained alongside the PostgreSQL schema.

## Testing

```bash
yarn test          # unit tests
yarn test:cov      # with coverage
make test          # integration run in containers (see below)
```

- Most suites use mocks and need nothing running.
- `credentials.service.spec.ts` is an **integration test**. It needs PostgreSQL, identity-service (with Vault) and credential-schema. Without them its tests fail with "Error generating DID". `make test` starts those services and runs it.
- `status-list.db.spec.ts` and `status-list.suspension.db.spec.ts` run against a real database and are skipped unless `STATUS_DB_TEST_URL` is set:

  ```bash
  docker run -d --rm --name pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=vc -p 55432:5432 postgres:15
  DATABASE_URL=postgresql://postgres:pw@localhost:55432/vc yarn prisma migrate deploy
  STATUS_DB_TEST_URL=postgresql://postgres:pw@localhost:55432/vc yarn test 'status-list.*db'
  ```

  The first covers concurrent revocations, random allocation, list rotation and legacy lists. The second covers suspension and reinstatement, racing changes, the reason codes table and the order of the status history.

## Project layout

```
src/
  main.ts                    startup, Swagger at /api
  app.controller.ts          GET /health
  credentials/
    credentials.controller.ts  HTTP routes
    credentials.service.ts     issue, verify, revoke, suspend, reinstate, search
    status-reasons.ts          action names, note limit, legacy reason code
    dto/                       request and response shapes
    documents.ts               JSON-LD contexts bundled for offline use
    utils/
      identity.utils.service.ts     calls identity-service
      schema.utils.service.ts       calls credential-schema
      credential-format.service.ts  signing per format
      status-list.service.ts        status lists: allocate, check, revoke
      status-list-sync.worker.ts    background job: applies pending changes and reconciles
      status-list-uri.ts            public addresses of lists and tokens
      status-list-repair.ts         repairs a stored list's proof and context to the form that was signed
      rendering.utils.service.ts    PDF, HTML and QR output
  revocation-list/           bit-string helper used by the status lists
prisma/                      schema and migrations
test/                        end-to-end tests
```

## Limitations

- **No authentication and no actor.** The service does not check callers and stores no actor with a status change. Protect it at the gateway or network level. Only the two status list routes are meant to be public.
- **Status lists hosted on other servers are not fetched.** They return `NOT_CHECKED` (`REMOTE_LIST_NOT_SUPPORTED`), so credentials from another issuer that carry a status are rejected by the default policy. Fetching needs safeguards (trusted issuers only, HTTPS only, no private addresses, size and time limits, caching) that are not built yet.
- **Suspension is not authorised here.** The registry checks Keycloak on its own revoke route only, and that route calls the older `DELETE /credentials/:id`. The suspend, reinstate, revoke and history routes are not proxied by `nginx/nginx.conf`; keep them internal or add authorisation at the gateway.
- **mdoc credentials have no status mechanism** and report `NOT_CHECKED` (accepted with a warning; oid4vc-service reports `checks.revocation` as `NOT_CHECKED` for them). The IETF Token Status List also covers mdoc, but the status reference would have to go inside the mdoc.
- **JWT VC keeps the nested `vc` claim shape.** With a status entry it is a VC 2.0 credential in that shape, not the VC-JOSE-COSE form.
- **The IETF Token Status List is still an IETF draft** (draft-ietf-oauth-status-list). The token uses two bits per entry (0 valid, 1 revoked, 2 suspended).
- A signed IETF token is a JWT. The CWT form (used for mdoc) is not produced.
- `CREDENTIAL_SERVICE_PUBLIC_URL` must be a public HTTPS address. It is signed into each credential and cannot be corrected later; the service does not check that it is HTTPS or reachable. Changing it later does not break verification here, because a list is found by its id and not by the host in the address. Outside verifiers still fetch the address signed into the credential, so keep the old address working or redirect it.
- The issuer key of a `did:rcw` issuer only resolves inside Sunbird RC. External verifiers need a `did:web` issuer (set `WEB_DID_BASE_URL` on identity-service).

## Authors and links

- Authors: [Yash Mittal](https://github.com/techsavvyash) and [Radhay Anand](https://github.com/radhay-1199)
- [W3C VC API](https://w3c-ccg.github.io/vc-api/)
- [W3C Bitstring Status List](https://www.w3.org/TR/vc-bitstring-status-list/)
- [W3C Verifiable Credentials Data Model 2.0](https://www.w3.org/TR/vc-data-model-2.0/)
