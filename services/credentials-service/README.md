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
| **Revoke** | Marks a credential revoked and publishes the change to a signed status list. |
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
| `DELETE /credentials/:id` | Revoke a credential |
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

Steps: validate against the schema, create the credential's DID, reserve a status list position (when status is enabled), sign through identity-service, store, and return the result. For `ldp_vc` the response holds the signed JSON-LD credential. For the other formats `credential` is the compact string, ready for a wallet.

Credentials issued with a status entry (status enabled) are issued as **VC Data Model 2.0** when they are JSON-LD or JWT: the 2.0 context (`https://www.w3.org/ns/credentials/v2`) replaces the 1.1 one, and `issuanceDate` / `expirationDate` become `validFrom` / `validUntil`. Bitstring Status List is defined for 2.0 only. SD-JWT VC keeps its own data model and carries an IETF status reference instead. mdoc carries no status. With status disabled, nothing changes.

## Verifying credentials

`POST /credentials/verify` accepts `{ "verifiableCredential": ..., "options": { "challenge": "...", "domain": "..." } }`. The `options` are only needed for presentations that must be bound to a request. Verifiable presentations (JsonWebSignature2020) are supported, as are all four credential formats.

Response:

```json
{
  "verified": true,
  "status": "ISSUED",
  "checks": [{
    "proof": "OK",
    "expired": "OK",
    "validFrom": "OK",
    "status": "OK",
    "statusAccepted": true,
    "statusDetails": [{ "purpose": "revocation", "result": "OK" }],
    "revoked": "OK"
  }],
  "warnings": []
}
```

| Field | Meaning |
|---|---|
| `verified` | The final verdict. True only when the signature is valid, the credential has not expired and is already valid, and the status is accepted by the policy. |
| `status` (top level) | The stored lifecycle state (`ISSUED`, `REVOKED`). Present for `GET /credentials/:id/verify`. |
| `checks[0].proof` | `OK` or `NOK` |
| `checks[0].expired` | `OK`, or `NOK` when expired (JWT `exp`, `validUntil` or `expirationDate`) |
| `checks[0].validFrom` | `OK`, or `NOK` when not valid yet (JWT `nbf`, `validFrom` or `issuanceDate`), allowing `VERIFY_CLOCK_SKEW_SECONDS` |
| `checks[0].replay` | Present only when `challenge` or `domain` were sent |
| `checks[0].status` | `OK`, `FAILED` or `NOT_CHECKED` (see below) |
| `checks[0].statusAccepted` | Whether the policy accepts that status |
| `checks[0].statusDetails` | One entry per status purpose, with a `reason` when relevant |
| `checks[0].revoked` | **Deprecated**, use `status`. `OK` or `NOK`; omitted when status is `NOT_CHECKED`. |
| `warnings` | Notes such as "status not checked: NO_STATUS_ENTRY" |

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

If a credential has **no** status entry, the stored state is the status, because this service records revocations itself: verifying by id gives `OK` (reason `DB_STATE`) for an active credential and `FAILED` for a revoked one. A credential presented without a stored record is `NOT_CHECKED`.

`statusDetails[].reason` explains each case. The W3C Bitstring Status List error names are used where the spec defines one:

| Reason | Result | Meaning |
|---|---|---|
| `REVOKED` | FAILED | The bit is on, or the stored state is revoked |
| `DB_STATE` | OK | No status entry, and the stored state says the credential is active |
| `STATUS_RETRIEVAL_ERROR` | NOT_CHECKED | The list could not be fetched (not found here, or a database error) |
| `STATUS_VERIFICATION_ERROR` | NOT_CHECKED | The list itself cannot be trusted: wrong issuer, outside its validity dates, bad signature, or published for another purpose |
| `STATUS_LIST_LENGTH_ERROR` | NOT_CHECKED | A Bitstring list shorter than the minimum (`STATUS_LIST_MIN_LENGTH`, 131,072) |
| `MALFORMED_VALUE_ERROR` | NOT_CHECKED | The entry is incomplete or the list cannot be read |
| `RANGE_ERROR` | NOT_CHECKED | The position is outside the list |
| `NO_STATUS_ENTRY` | NOT_CHECKED | The credential has no status entry |
| `UNSUPPORTED_FORMAT` | NOT_CHECKED | The format (mdoc) has no status mechanism |
| `STATUS_DISABLED` | NOT_CHECKED | The credential has an entry but `STATUS_LIST_ENABLED` is off |
| `UNSUPPORTED_TYPE` | NOT_CHECKED | The entry is of a type this service does not know |
| `REMOTE_LIST_NOT_SUPPORTED` | NOT_CHECKED | The list is hosted on another server |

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
- **Cacheable.** `Cache-Control: public, max-age=<ttl>` and an `ETag` that changes whenever the list changes. A request with a matching `If-None-Match` gets `304 Not Modified`.
- **`ttl`.** The W3C list carries `ttl` in **milliseconds**, the IETF token in **seconds**, both from `STATUS_LIST_TTL` (default 300 s). A revocation reaches verifiers within that time.
- **No tracking.** Nothing records who fetches a list: the routes do not log requests, and the gateway location has `access_log off`.
- **IETF token.** `typ: statuslist+jwt`, signed by the list issuer. Payload: `iss`, `sub` (the token URL, equal to the credential's `uri`), `iat`, `exp` (24 h), `ttl`, and `status_list = { bits: 1, lst }`. `lst` is zlib-compressed, base64url, with the least significant bit of each byte first. A signed token is reused until the list changes or its `ttl` passes.

### Revoking

`DELETE /credentials/:id`:

1. The credential is marked `REVOKED` and `statusListSynced=false` (with the time) in one database write. Verifying by id says `FAILED` from this moment.
2. The service updates the status list immediately. All revocations waiting for that list are applied with one signature.
3. If that fails, the revocation stands and a background worker retries until the list shows it, then sets `statusListSynced=true`.

Until the list is updated, a verifier reading **only the published list** may still see the credential as valid. Verifying by id already says `FAILED`.

**Revocation is permanent.** Nothing in this service turns a revocation bit off. Two writers updating one list at once cannot overwrite each other: a list update is only accepted if the list is unchanged since it was read, otherwise it is redone on the newer list.

### Keeping the database and the lists in step

The background worker (only when `STATUS_LIST_ENABLED=true`) runs two jobs:

- **Sync** (every `STATUS_SYNC_INTERVAL_MS`): applies revocations that have not reached their list, and logs an error line starting `STATUS_SYNC_ALERT` when one has waited longer than `STATUS_SYNC_ALERT_AFTER_MS` (default 15 minutes). Alert on that log line.
- **Reconciliation** (every `STATUS_RECONCILE_INTERVAL_MS`, first pass a minute after start): compares the database with every list, in both directions.
  - revoked in the database but the bit is off: set again
  - bit on but no revoked credential in the database: logged as `STATUS_RECONCILE_ALERT`, and **never cleared**

### Positions are random

Positions are chosen at random and reserved in the `StatusListAllocations` table, so two credentials never share one and a position does not reveal when a credential was issued. Taking a slot (the counter) and reserving the position happen in **one database transaction**, so a failure cannot use up a slot without a position. A list is retired when `STATUS_LIST_FILL_LIMIT` of it has been handed out, and a new list is started. Issuance **fails** if a position cannot be reserved, rather than issuing a credential that cannot be revoked.

### Upgrading from RevocationList2020

Run the migrations (`prisma migrate deploy`). Nothing else is required.

- New credentials get the new entry, and the issuer's next allocation starts a new Bitstring list.
- JSON-LD and JWT credentials issued with a status entry are now VC 2.0 (see Issuing). Earlier credentials stay as they were.
- Old credentials keep their entry and list. They still verify and can still be revoked.
- Credentials already `REVOKED` in the database are re-applied to their lists once, which repairs any earlier case where the list was never updated.
- Verification now **also** checks the list's signature, issuer and dates. A legacy list whose signature cannot be verified turns its credentials `NOT_CHECKED`, and so rejected by default.

## Configuration

Environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | required | PostgreSQL connection string |
| `IDENTITY_BASE_URL` | required | identity-service base URL |
| `SCHEMA_BASE_URL` | required | credential-schema service base URL |
| `PORT` | `3000` | HTTP port |
| `CREDENTIAL_SERVICE_BASE_URL` | none | Base URL of this service. Used for the verify link inside QR codes, and as the fallback for the public URL below. In the Docker deployment it is the internal address. |
| `CREDENTIAL_SERVICE_PUBLIC_URL` | falls back to the above | Public **HTTPS** base URL reachable by external verifiers. Used for the status list addresses and the SD-JWT `status.status_list.uri`. Set it in any real deployment. |
| `QR_TYPE` | link | `W3C_VC` puts the whole credential in the QR code. Anything else puts a link to `/credentials/:id/verify`. |
| `STATUS_LIST_ENABLED` | `false` | Embed a status entry when issuing and check it when verifying |
| `STATUS_LIST_BASE_URL` | `<public URL>/credentials/status-list` when a public URL is set | Where W3C status lists are published. Without any public URL the entry holds the list id, and only this service can resolve it. |
| `STATUS_LIST_LENGTH` | `131072` | Positions per list (the W3C minimum). Applies to new lists only. |
| `STATUS_LIST_MIN_LENGTH` | `131072` | Shortest Bitstring list a verifier accepts |
| `STATUS_LIST_FILL_LIMIT` | `0.5` | Fraction of a list handed out before a new one starts |
| `STATUS_LIST_TTL` | `300` | Seconds a verifier may cache a list. Published as the W3C `ttl` (in ms), the IETF `ttl` (in s) and `Cache-Control: max-age`. |
| `STATUS_TRUSTED_ISSUERS` | none | Comma-separated DIDs trusted to publish a status list for another issuer's credentials |
| `STATUS_SYNC_INTERVAL_MS` | `60000` | How often pending revocations are applied. `0` turns it off. |
| `STATUS_SYNC_ALERT_AFTER_MS` | `900000` | A revocation waiting longer than this raises `STATUS_SYNC_ALERT` |
| `STATUS_RECONCILE_INTERVAL_MS` | `21600000` | How often the full comparison runs (6 hours). `0` turns it off. |
| `ALLOW_UNCHECKED_STATUS` | `false` | Accept credentials whose declared status could not be checked |
| `VERIFY_CLOCK_SKEW_SECONDS` | `300` | Allowed difference between this server's clock and a credential's or list's dates |
| `SHADOW_DATABASE_URL` | none | Only for `prisma migrate dev` (creating migrations) |

`ENABLE_AUTH` and `JWKS_URI` appear in the compose files but this service does not read them. See [Limitations](#limitations).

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
| `RevocationLists` | Per issuer: the current status list, its format and size, and how many positions are used |
| `StatusListAllocations` | Reserved `(list, position)` pairs |

Key columns on `VerifiableCredentials`: `status` (`PENDING`, `ISSUED`, `REVOKED`), `format`, `statusListCredential` and `statusListIndex` (where its flag is), and `statusListSynced` (false while a revocation has not reached the published list).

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
- `status-list.db.spec.ts` runs against a real database and is skipped unless `STATUS_DB_TEST_URL` is set:

  ```bash
  docker run -d --rm --name pg -e POSTGRES_PASSWORD=pw -e POSTGRES_DB=vc -p 55432:5432 postgres:15
  DATABASE_URL=postgresql://postgres:pw@localhost:55432/vc yarn prisma migrate deploy
  STATUS_DB_TEST_URL=postgresql://postgres:pw@localhost:55432/vc yarn test status-list.db
  ```

  It covers concurrent revocations, random allocation, list rotation and legacy lists.

## Project layout

```
src/
  main.ts                    startup, Swagger at /api
  app.controller.ts          GET /health
  credentials/
    credentials.controller.ts  HTTP routes
    credentials.service.ts     issue, verify, revoke, search
    dto/                       request and response shapes
    documents.ts               JSON-LD contexts bundled for offline use
    utils/
      identity.utils.service.ts     calls identity-service
      schema.utils.service.ts       calls credential-schema
      credential-format.service.ts  signing per format
      status-list.service.ts        status lists: allocate, check, revoke
      status-list-sync.worker.ts    background job applying pending revocations
      rendering.utils.service.ts    PDF, HTML and QR output
  revocation-list/           bit-string helper used by the status lists
prisma/                      schema and migrations
test/                        end-to-end tests
```

## Limitations

- **No authentication.** The service does not check callers. Protect it at the gateway or network level. Only the status list routes are meant to be public.
- **Status lists hosted on other servers are not fetched.** They return `NOT_CHECKED` (`REMOTE_LIST_NOT_SUPPORTED`), so credentials from another issuer that carry a status are rejected by the default policy. Fetching needs safeguards (trusted issuers only, HTTPS only, no private addresses, size and time limits, caching) that are not built yet.
- **Only revocation is issued.** Suspension and reinstatement are not implemented yet.
- **mdoc credentials have no status mechanism** and report `NOT_CHECKED` (accepted with a warning). The IETF Token Status List also covers mdoc, but the status reference would have to go inside the mdoc.
- **JWT VC keeps the nested `vc` claim shape.** With a status entry it is a VC 2.0 credential in that shape, not the VC-JOSE-COSE form.
- **The IETF Token Status List is still an IETF draft** (draft-ietf-oauth-status-list). It only uses one bit per entry (valid or revoked).
- A signed IETF token is a JWT. The CWT form (used for mdoc) is not produced.
- The issuer key of a `did:rcw` issuer only resolves inside Sunbird RC. External verifiers need a `did:web` issuer (set `WEB_DID_BASE_URL` on identity-service).

## Authors and links

- Authors: [Yash Mittal](https://github.com/techsavvyash) and [Radhay Anand](https://github.com/radhay-1199)
- [W3C VC API](https://w3c-ccg.github.io/vc-api/)
- [W3C Bitstring Status List](https://www.w3.org/TR/vc-bitstring-status-list/)
- [W3C Verifiable Credentials Data Model 2.0](https://www.w3.org/TR/vc-data-model-2.0/)
