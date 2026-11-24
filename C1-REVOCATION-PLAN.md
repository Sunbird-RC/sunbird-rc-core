# C1: Revocation and Status Verification — Plan

## What C1 is

Once a credential is issued and signed, it cannot be edited. If it must later be cancelled (a degree withdrawn, a licence revoked), the issuer needs another way to say "this credential is no longer valid".

Sunbird RC does this with a **status list**: a long row of on/off flags published by the issuer. Each credential is given one **position** in the row. Revoking a credential switches its flag on. A **verifier** (anyone checking a credential) looks at that one position to see whether the credential is still good.

C1 makes this mechanism reliable, private and standards-compliant. It all ships in one release.

## Which list format each credential type uses

| Credential type | Status reference inside the credential | List |
|---|---|---|
| JSON-LD | A W3C status entry, in a credential issued as VC Data Model 2.0 | W3C Bitstring Status List |
| JWT VC | The same, inside the credential claim, also VC Data Model 2.0 | W3C Bitstring Status List |
| SD-JWT VC | The IETF status claim (a list address and a position). The W3C entry is kept as well, so earlier verifiers still work. | IETF Token Status List, built from the same underlying list |
| mdoc | None. Reported as NOT_CHECKED. | None |

The IETF Token Status List is the format that SD-JWT VC verifiers and wallet profiles expect. It is still an IETF draft, so the draft version will be pinned.

## Problems today

| # | Problem | Impact |
|---|---|---|
| 1 | When a verifier cannot check status, the result simply leaves the status out. | A credential that was never checked looks valid. |
| 2 | If the status list is missing or damaged, the check answers "not revoked". | A revoked credential can pass as valid. |
| 3 | Revoking updates the database first and the published list second. If the second step fails, the failure is ignored. Nothing compares the two later. | The database says "revoked" but verifiers reading the list still accept it, and nobody notices. |
| 4 | Two people revoking at the same moment can overwrite each other. | One revocation is silently lost. |
| 5 | If a status position cannot be assigned at issue time, the credential is issued without one. | A credential that can never be revoked. |
| 6 | Positions are handed out in order, and lists are smaller than the standard minimum. | A position reveals when a credential was issued and how many exist. |
| 7 | The list format is an experimental draft, and its address is not a web link. | Other systems cannot read it, and it cannot pass standard conformance tests. |
| 8 | JSON-LD credentials with a status entry fail to sign or to verify in the current setup. | Status cannot be used with JSON-LD credentials at all. |
| 9 | SD-JWT credentials carry no status reference that external verifiers understand (reported as issue 381). | A wallet or outside verifier cannot detect that an SD-JWT credential was revoked. |
| 10 | The status list itself is trusted without checking it. | A forged or expired list would be believed. |
| 11 | Status lists are not published in a cache-friendly, private way. | Verifiers cannot cache or revalidate them, and fetches can be tracked. |
| 12 | Only the end date of a credential is checked, not its start date. Some end dates inside JWT credentials are ignored. | A credential that is not valid yet, or has expired, can pass. |
| 13 | Our own database record can turn an unreadable list into "valid". | It contradicts the rule that "could not tell" is never valid. The fix keeps the record as the status for credentials that have no list entry. |
| 14 | mdoc credentials take a list position that nothing can ever use. | Wasted positions, and a revocation nobody can read. |

## Planned changes

### 1. A clear three-way status result

**What.** Today a status check effectively gives two answers, or none. We replace this with exactly three, always returned, always with a short reason.

| Result | Meaning | When it is given |
|---|---|---|
| **OK** | We checked, and the credential has not been cancelled. | The credential's flag in the list is off. Also: the credential has no status entry, but our own record (when verifying a stored credential) says it is active. |
| **FAILED** | We checked, and the credential has been cancelled. | The credential's flag in the list is on, or our own record says it was revoked. |
| **NOT_CHECKED** | We could not tell. This is **not** a statement that the credential is valid. | Any case where the check could not be completed. See the reasons below. |

Two rules:
- **"Could not tell" is never reported as "valid".**
- **If a credential has a status entry, the list decides.** Our own record can only make the result stricter (revoked means FAILED). It can never turn an unchecked status into OK.
- **If a credential has no status entry,** our own record is the status, because this system records revocations itself. A stored active credential is OK, and a stored revoked one is FAILED.

**Reasons a status is NOT_CHECKED.** Where the W3C Bitstring Status List standard defines an error name, that name is used.

| Reason | In plain words |
|---|---|
| STATUS_RETRIEVAL_ERROR | The list could not be fetched: it is not available here, or the database failed. |
| STATUS_VERIFICATION_ERROR | The list cannot be trusted: wrong issuer, outside its validity dates, invalid signature, or published for a different purpose. |
| STATUS_LIST_LENGTH_ERROR | The list is shorter than the standard minimum. |
| MALFORMED_VALUE_ERROR | The entry is incomplete, or the list cannot be read. |
| RANGE_ERROR | The credential's position is larger than the list. |
| No status entry | The credential carries no status information, so there is nothing to look up. |
| Status feature off | The credential has a status entry, but this system's status feature is switched off. |
| Unsupported entry type | The entry is of a kind this system does not understand. |
| Format has no status | The credential format (mdoc) has no status mechanism in this system. |
| List hosted elsewhere | The list belongs to another organisation's server. We do not fetch it (see Out of scope). |

**The final verdict.** The response also carries one overall answer, "verified". It is true only when **all** of these hold: the signature is valid, the credential has not expired, the credential is already valid (its start date has passed, allowing a small clock difference), and the status is acceptable under the policy below. Callers read this one field instead of combining the separate checks themselves.

### 2. A verification policy

**What it is.** The three-way result describes what we found. The **policy** is the rule that decides what to do with it. It matters for exactly one case: NOT_CHECKED, because "we could not tell" can be acceptable or dangerous depending on why.

| Result | Default decision |
|---|---|
| OK | Accept |
| FAILED | Reject |
| NOT_CHECKED, because the issuer **promised nothing** (no status entry, or mdoc) | Accept, with a warning that status was not checked |
| NOT_CHECKED, because the issuer **did declare a status** but we could not check it | **Reject** |

**Why it is split this way.**
- Rejecting every credential without a status entry would break all credentials issued before this feature existed.
- Accepting every unchecked credential would let a revoked credential through whenever its list happens to be unreadable.
- The middle path trusts what the issuer never promised, and refuses what the issuer promised but we cannot confirm.

**Adjustable.** A system setting can relax the last row, so an operator who prefers availability over strictness can accept such credentials. They are still reported as NOT_CHECKED, never as OK.

### 3. Reliable revocation, and a regular full comparison

**Problem.** Revoking changes our database and then the published list. If the second step fails, the failure is ignored, so the database and list disagree.

**Change.**
1. The revocation is recorded in the database immediately, together with a marker: "the published list has not caught up yet", and the time.
2. The system updates the list straight away.
3. If that fails, the revocation still stands, and a background job retries about once a minute until the list matches, then clears the marker.
4. On upgrade, every revocation already in the database is marked once for re-application. This repairs any earlier case where the list was never updated.
5. **Alert.** If a revocation has been waiting longer than a set time (15 minutes by default), the system raises an alert.
6. **Full comparison, every few hours.** The system compares the database with every published list in **both directions**:
   - revoked in the database but the flag is off: the flag is set again
   - flag on but no revoked credential in the database: reported as an alert, and **never switched off** (see "Revocation is permanent")

**How the new column is used.** The marker is the column `statusListSynced` on `VerifiableCredentials`, and the waiting time is read from the existing `updated_at` column.
- When a credential is revoked, its status becomes revoked, `statusListSynced` is set to false and `updated_at` is set to the current time, all in the same database write. False means "revoked, but the published list does not show it yet".
- The immediate update and the background job both look for credentials that are revoked, have `statusListSynced` false, and have a list position. Those are the revocations still waiting. The alert measures how long the oldest of them has waited.
- Once a credential's flag has been set in the list, `statusListSynced` is set back to true and the credential is no longer picked up.
- On upgrade, the migration sets `statusListSynced` to false for every credential that is already revoked and has a list position.
- For all other credentials the default is true, so they are never picked up. The full comparison sets it back to false for any revoked credential whose flag turns out to be off.

**What remains.** There is a short window between steps 1 and 2 (or longer if the update keeps failing). During it, a check made through our own record already says FAILED, while a verifier reading only the published list may still see OK until the list catches up. The alert exists for the case where that window does not close.

### 4. No lost revocations

**Problem.** Updating a list means reading it, changing it, signing it and saving it. If two people revoke at the same moment, both read the same version, and whoever saves last overwrites the other. One revocation disappears without any error.

**Change.** A save is accepted only if the list is still the version that was read. If someone else saved in the meantime, the update is redone on the newer list. After five failed attempts an error is raised rather than giving up silently, and the revocation is still retried by the background job. When several revocations are waiting for one list, they are applied together in a single update.

**How the new column is used.** The group of "waiting" revocations is found through `statusListSynced` (false), and is grouped by the list each credential belongs to. If the update succeeds, each credential in the group has its `statusListSynced` set to true, one at a time, so two workers running together cannot block each other in the database. If the update fails after the five attempts, `statusListSynced` stays false, so the revocation is not lost and the background job picks it up again.

### 5. No credentials that can never be revoked

**Problem.** If a status position cannot be assigned while issuing, the credential is currently issued without status and nobody is told.

**Change.** Issuance fails with an error instead. The caller can retry. No credential leaves the system without a way to revoke it. This includes the rare case where no free position can be reserved after many tries (see "Random positions").

### 6. Random positions in larger lists

**Problem.** Positions are handed out 0, 1, 2 and so on. Anyone who sees a credential's position can tell roughly when it was issued and how many credentials share the list, which weakens privacy. Lists are also smaller than the W3C minimum.

**Change.**
- Positions are chosen at random and reserved, so two credentials can never share one, even when issued simultaneously.
- Lists have at least 131,072 positions, the standard's minimum.
- A list is retired once about half is used, and a new one is started. Random picks collide more often as a list fills, so stopping at half keeps assignment fast, and the list still holds tens of thousands of credentials, which keeps each one hidden in a large crowd.
- **One transaction.** Raising the counter and reserving the position happen together in a single database transaction. If reserving fails, the counter increase is undone, so a failure can never use up a slot without a position being claimed.

**How the new columns and table are used.** Issuing a credential takes two steps, both inside that one transaction.
1. **Take a slot in the list.** The system reads the issuer's current list from `RevocationLists`. It checks `latestListFormat`: if the list is an old-format one, it is not used, and a new list is started. It then uses `lastCredentialIdx`, which counts how many positions have been handed out. The count is raised by one in a single step that succeeds only while the count is still below half of `latestListLength`. If it does not succeed, the list is full, and a new one is started.
2. **Reserve a random position.** A random number between 0 and `latestListLength` is chosen. The system tries to add the pair (`listId`, `idx`) to the table `StatusListAllocations`. Because those two columns together are the primary key, the database refuses a pair that already exists. If it is refused, another random number is tried. If it is accepted, that position belongs to the credential.

When a new list is started, its row in `RevocationLists` is updated: `latestListFormat` is set to the new format, `latestListLength` to the size of the new list, and `lastCredentialIdx` is reset to zero. Using the stored `latestListLength` means each list keeps its own size, even if the default size is changed later.

### 7. Move to the W3C standard

**Problem.** The list format in use is an experimental draft that its own authors advise against implementing. Its address is an internal identifier rather than a web link.

**Change.** New JSON-LD and JWT credentials use the **W3C Bitstring Status List**, a finished standard (May 2025). Each list is published at a web address any verifier can use, and entries carry a stated purpose (revocation), which also prepares the ground for suspension (C2). SD-JWT VC credentials use the IETF list (see item 11). Credentials issued earlier keep their old entries and lists: they still verify and can still be revoked, and the old lists are never used for new credentials.

**How the new columns are used.** `RevocationLists.latestListFormat` is what separates old from new. Existing rows default to the old format and a size of 100000 in `latestListLength`, which describes them correctly. The first time an issuer needs a position after the upgrade, the system sees the old format, stops using that list and starts a new W3C-format one, recording the new format and size in the same row. The old list stays on record and keeps working for checking and revoking.

### 8. Make status work with JSON-LD credentials, as VC Data Model 2.0

**Problem.** The W3C Bitstring Status List is defined only for VC Data Model 2.0. JSON-LD credentials are also signed over their field definitions: a field that no definition file explains is rejected, because it would otherwise be left out of the signature and could be altered undetected. The status fields are not defined by the older 1.1 definitions, so signing failed. Separately, the verification step refused to verify any credential carrying a status entry.

**Change.**
- A JSON-LD or JWT credential that gets a status entry is issued as **VC Data Model 2.0**. Its context is exactly **https://www.w3.org/ns/credentials/v2**, which replaces the 1.1 context (https://www.w3.org/2018/credentials/v1), and which already defines every status field. Other contexts in the credential, such as a schema's own, are kept in place.
- The credential's dates are renamed: the issue date becomes the valid-from date, and the expiry date becomes the valid-until date.
- The status list credential itself uses the same 2.0 context.
- The 2.0 definitions are bundled with the system, so no internet access is needed.
- The verification step is adjusted so credentials with a status entry verify normally, while status is evaluated by the three-way check above.
- Credentials issued without status, and credentials issued earlier, are left as they are.

**Known limit.** A JWT credential keeps the nested credential shape used today. It carries 2.0 content, but it is not the newer form where the credential is the whole token.

### 9. Fix the callers

**Problem.** The presentation service (used when wallets present credentials) treats a missing status as fine, and reports revocation as OK in every case.

**Change.** It uses the three-way result and the policy. It reports NOT_CHECKED honestly when nothing was checked, and rejects credentials whose status could not be confirmed when the policy says so.

### 10. Housekeeping

- Remove an old, unused duplicate of the status list code, which still used in-order positions and had a bug of its own.
- Update the documentation, including what changes on upgrade.
- Add the database changes needed (see the next section) as migrations.

### 11. SD-JWT VC: the IETF Token Status List

**Problem.** An SD-JWT credential carries no status reference that outside verifiers can use, so a revoked credential still looks valid to them. This was reported as issue 381. The maintainers agreed the direction on that issue, and pull request 386 implements the first part.

**Change.**
- Every SD-JWT credential that gets a status position carries a **status claim** with the list address and the position. The claim is plain text and is never one of the selectively disclosable claims.
- A new public address serves the list as an **IETF Token Status List token**: a signed token, built from the same underlying list, so it always matches the W3C list. Its type, signing, claims and bit order follow the IETF draft: type `statuslist+jwt`, an issuer, a subject equal to the address in the credential, an issue time, an expiry of 24 hours, a cache time in seconds, and the list itself (one bit per credential, compressed, least significant bit first).
- The address in the credential is built from a new **public address setting**, which falls back to the existing service address. In the standard Docker setup the existing address is the internal one, so the public setting must be set for outside verifiers.
- The gateway gains one location for the status list paths, for GET requests only, so the issue and revoke endpoints stay private.
- Our own verifier reads the new claim and checks it against the same list, falling back to the W3C entry for SD-JWT credentials issued earlier. If both are present, only the IETF claim is used.
- Names, paths and settings match pull request 386, so the two merge without a clash. We add what that pull request does not have: cache validators, reuse of a signed token while the list is unchanged, and the verification side.

**Also fixed on the way.** A claim in the credential subject with the same name as one the issuer sets (for example the status claim) would silently overwrite the issuer's claim. Such credentials are now refused with a clear error.

**Not covered here.** The token is a JWT. The CBOR form used for mdoc is not produced (see item 16). A verifier outside Sunbird RC also needs to resolve the issuer's key, which needs a web-based issuer identifier rather than the Sunbird-internal one.

### 12. Verify the status list itself

**Problem.** Today the list's bits are believed without checking the list.

**Change.** Before any bit is read, the verifier checks that:
- the list was published by the **credential's own issuer**, or by an issuer on a configured trusted list
- the list is **within its validity dates**, allowing a small clock difference
- the list's **signature** is valid
- the list is **long enough**, and was published for the purpose the entry asks for

Any failure gives NOT_CHECKED with the matching reason (STATUS_VERIFICATION_ERROR for the first three, STATUS_LIST_LENGTH_ERROR for the length). A list that has been verified is remembered for a minute, keyed by its exact content, so the signature is not re-checked on every credential, and a revocation is noticed immediately.

### 13. Publishing the lists

**Change.**
- **Public, no login.** The gateway exposes the status list addresses and nothing else from this service.
- **Cacheable.** Each list is served with a cache time that matches its stated time-to-live, and with a version tag. A verifier that already has the current version gets a "not modified" answer.
- **Time-to-live.** Published inside the W3C list in milliseconds and inside the IETF token in seconds, from one setting (5 minutes by default). A revocation reaches verifiers within that time.
- **No tracking.** The service does not log requests for these paths, and the gateway location does not write an access log, so nobody records who fetches a list.

### 14. Check when a credential starts, and read every end date

**Change.** The verdict now also checks the credential's **start date** (the JWT start claim, or the valid-from date, or the older issue date), allowing a small clock difference (5 minutes by default, adjustable). A credential that is not valid yet is rejected. Separately, the end date inside JWT credentials is now read from every place it can be: the token's own expiry claim, the 2.0 valid-until date and the older expiry date. Before, some of these were ignored.

### 15. Revocation is permanent

**Change.** The background job and the comparison job only ever switch flags **on**. Nothing in the service switches a revocation flag off. A flag that is on without a matching revoked credential is reported for a person to look at. Suspension, which must be reversible, will use its own list (C2).

### 16. mdoc

**Change.** mdoc stays NOT_CHECKED and is accepted with a warning, as the policy says for credentials that promise nothing. It no longer takes a list position, because nothing in an mdoc can point at it. Supporting mdoc would mean putting an IETF status reference inside the mdoc and producing the CBOR form of the token. That is not part of this release.

## Database changes

| Table | Column | Type | Default | Purpose |
|---|---|---|---|---|
| `VerifiableCredentials` | `statusListSynced` (new) | true / false | true | Marks a revoked credential whose flag has not yet reached the published list (false). The background job looks for these and retries. |
| `VerifiableCredentials` | `updated_at` (existing, now also set at revocation) | date and time | unchanged | When a revocation became pending. The alert measures how long the oldest pending one has waited. |
| `RevocationLists` | `latestListFormat` (new) | text | `RevocationList2020` | Format of the issuer's current list. Lets the system tell old lists from new ones. New lists are stored as `BitstringStatusList`. |
| `RevocationLists` | `latestListLength` (new) | whole number | 100000 | Number of positions in the issuer's current list. Positions are picked within this size, so a later change of the default does not break existing lists. |
| `RevocationLists` | `lastCredentialIdx` (existing, meaning changed) | whole number | unchanged | Used to mean "the next position to hand out". It now means "how many positions have been handed out from the current list", and decides when the list is retired. No schema change. |
| `StatusListAllocations` (new table) | `listId` | text | none | The list a position belongs to. |
| `StatusListAllocations` (new table) | `idx` | whole number | none | The reserved position. `listId` and `idx` together form the primary key, so the database itself refuses to hand out the same position twice. |

Existing columns, such as `statusListIndex` and `statusListCredential` on `VerifiableCredentials`, are unchanged. All new columns have defaults describing the old behaviour, so existing data is unchanged by the upgrade.

## Related issue and pull request

| | What it is | How it fits |
|---|---|---|
| Issue 381 | Reports that SD-JWT credentials have no status reference external verifiers can use | Covered by item 11 |
| Pull request 386 | Adds the IETF token endpoint, the status claim in SD-JWT credentials, the public address setting, the cache time setting and the gateway location | Item 11 includes the same behaviour with the same names, plus the additions listed there. It also covers part of item 13. |

## Existing credentials

- Credentials issued before the change keep working. They still verify and can still be revoked.
- Their old lists are never used for new credentials.
- New credentials get the new format automatically after the upgrade.
- Earlier JSON-LD and JWT credentials stay VC Data Model 1.1. Only credentials issued with a status entry after the upgrade are 2.0.
- Verification now also checks the list's own signature, issuer and dates. If an old list's signature cannot be verified, its credentials become NOT_CHECKED and are rejected by default.

## Choices for approval

| # | Choice | Proposed |
|---|---|---|
| 1 | Credentials with no status entry | Accept with a warning |
| 2 | A declared status that cannot be checked | Reject by default |
| 3 | Issuance when a status position cannot be assigned | Fail the request |
| 4 | Status lists hosted by other organisations | Not fetched in this release (security risk); reported as NOT_CHECKED |
| 5 | When a list is retired | At about 50% full |
| 6 | Old list format | Keep readable and revocable; never used for new credentials |
| 7 | JSON-LD and JWT credentials that get a status entry | Issued as VC Data Model 2.0. This changes their context and date names, so each schema's own context must work under 2.0. |
| 8 | Who may publish a credential's status list | The credential's own issuer, plus any issuer on a configured trusted list |
| 9 | SD-JWT credentials | Carry both the IETF claim and the W3C entry |
| 10 | mdoc | Stay NOT_CHECKED and take no list position |
| 11 | Clock difference allowed, and how long before an unapplied revocation raises an alert | 5 minutes, and 15 minutes |

**Why choice 4.** Fetching a list means contacting an address written inside a credential. A malicious credential could point that address at an internal system and make our server contact it. Supporting other organisations' lists needs safeguards: trusted issuers only, secure connections only, no internal addresses, size and time limits, and caching. Until then, credentials from other issuers that carry a status are rejected by the default policy.

## Out of scope

- Fetching status lists hosted by other organisations (choice 4).
- Suspension and reinstatement (C2). C1 prepares the ground for it.
- mdoc status, and the CBOR form of the token.
- Running the official W3C and IETF conformance test suites (C6).

## How it will be verified

- Automated tests for every result and reason, for each credential format.
- Tests with real signatures and no network access, including a signed status list and a tampered one.
- Tests against a real database for simultaneous revocations, random position assignment, the single transaction and its rollback, list rotation, the full comparison, the alert, cache validators and migrations.
- The IETF encoding checked against the example in the draft itself.
- Old credentials and old lists checked to confirm they still work.
