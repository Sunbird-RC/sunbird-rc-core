# Signing Key Management

identity-service signs credentials with issuer keys held by a key provider. The default works as v2.1 did: no new settings and no key migration.

| You are | Do |
|---|---|
| Upgrading from v2.1 | Nothing. Existing DIDs, credentials and settings keep working. Back up Postgres and Vault first (section 8). |
| Installing with Docker Compose | Run `setup_vault.sh` or `enable-v2.sh` as before. |
| Wanting keys that never leave the KMS | Use Vault Transit (section 3) or Azure Key Vault (section 4) for new installs. On an existing install, DIDs created before the switch cannot sign until their keys are migrated; no migration tool ships with this release. |

## 1. Providers

| `KEY_PROVIDER` | Where keys are kept | Key types |
|---|---|---|
| `vault-kv` (default) | Vault KV, used inside identity-service, as in v2.1 | Ed25519, P-256, RSA |
| `vault-transit` | Vault Transit; keys never leave Vault | Ed25519, P-256 |
| `azure-keyvault` | Azure Key Vault (Standard, Premium) or Managed HSM; keys never leave Azure | P-256 only |
| `custom` | Your own module (AWS KMS, GCP KMS, …) | Your choice |

## 2. Vault KV (default)

Uses the Vault settings v2.1 already has (`VAULT_BASE_URL`, `VAULT_TOKEN`, `VAULT_ROOT_PATH`, `VAULT_TIMEOUT`, `VAULT_PROXY`), unchanged. Nothing to add.

identity-service reads private keys from KV to sign, as v2.1 did, and logs a warning at startup saying so. Use section 3 or 4 to keep keys inside a KMS.

## 3. Vault Transit

```bash
KEY_PROVIDER=vault-transit
VAULT_TRANSIT_MOUNT=transit    # optional
```

**Docker Compose:** `setup_vault.sh` and `enable-v2.sh` enable Transit.

**Kubernetes:** enable Transit once (`vault secrets enable transit`).

**Vault token:** in production, give identity-service a token with only this policy (`transit` is the mount):

```hcl
path "transit/keys/+"          { capabilities = ["create", "update", "read"] }
path "transit/sign/+"          { capabilities = ["update"] }
path "transit/sign/+/sha2-256" { capabilities = ["update"] }
```

## 4. Azure Key Vault / Managed HSM

```bash
KEY_PROVIDER=azure-keyvault
KEY_PROVIDER_URL=https://<name>.vault.azure.net # Managed HSM: https://<name>.managedhsm.azure.net
KEY_PROTECTION=hsm              # hsm (Premium, Managed HSM) or software (Standard)
KEY_PROVIDER_AUTH_METHOD=client-secret # or managed-identity
AZURE_TENANT_ID=<tenant-id>     # client-secret only
AZURE_CLIENT_ID=<app-id>        # client-secret; managed identity only if user-assigned
AZURE_CLIENT_SECRET=<secret>    # client-secret only; keep in a secret store
REQUIRED_KEY_ALGORITHMS=P-256   # Azure has no Ed25519
SIGNING_ALGORITHM=JsonWebSignature2020
```

**Login**

| Method | Use on | Steps |
|---|---|---|
| `client-secret` | Outside Azure, and AKS | `az ad sp create-for-rbac --name rc-identity-service`; use `appId`, `tenant`, `password` as client ID, tenant ID, secret |
| `managed-identity` | Azure VM, App Service, Functions | Enable an identity on the host; set `AZURE_CLIENT_ID` only for a user-assigned identity |

**Access:** identity-service needs read, create and sign on keys.

| Vault setup | Grant the login identity |
|---|---|
| Key Vault, Azure RBAC | A custom role with data actions `Microsoft.KeyVault/vaults/keys/read`, `keys/create/action`, `keys/sign/action`; or built-in `Key Vault Crypto Officer` (also allows delete and purge) |
| Key Vault, access policies | Key permissions Get, Create, Sign |
| Managed HSM | Built-in `Managed HSM Crypto User`, scope `/keys` |

JSON-LD credentials are signed with `ecdsa-rdfc-2019` (P-256); JWT, SD-JWT and mdoc work as on Vault.

## 5. Custom provider

Set `KEY_PROVIDER=custom` and `KEY_PROVIDER_MODULE=/absolute/path/provider.js`, a path inside the identity-service container (on Docker Compose, mount the file into it). The module exports `createProvider(env)` returning the interface in `services/identity-service/src/keys/key-provider.ts`. Test it with `services/identity-service/src/keys/testing/key-provider.contract.ts`.

## 6. Other settings

All optional; the defaults keep v2.1 behaviour.

| Setting | Default | Effect |
|---|---|---|
| `SIGNING_ALGORITHM` | `Ed25519Signature2020` | Key type of new DIDs; JSON-LD proofs follow the key. `eddsa-rdfc-2022` gives new DIDs a `Multikey` and W3C Data Integrity proofs, which verifiers must support (credentials-service does) |
| `ENFORCE_KEY_AUTHORITY` | `false` | Needs `ENABLE_AUTH=true`, as the authority comes from the verified token. `true`: a key created by a caller whose token carries an authority signs only for callers with the same authority. Keys created without one, including every key from v2.1, sign for any caller |
| `AUTHORITY_CLAIM` | `authority` | Token claim read as the caller's authority |
| `REQUIRED_KEY_ALGORITHMS` | `Ed25519,P-256` | Key types the provider must support at startup |

## 7. Check it works

1. Start identity-service. Log shows `Signing keys held by KEY_PROVIDER '<provider>'`.
2. `POST /did/generate` returns a DID document with `#key-0`.
3. Issue and verify a credential.

| Error | Fix |
|---|---|
| `... is required` at startup | Set the named variable |
| `does not support: Ed25519` at startup | Azure: `REQUIRED_KEY_ALGORITHMS=P-256` |
| `Default key type ... is not supported` at startup | Azure: `SIGNING_ALGORITHM=JsonWebSignature2020` |
| `Key creation failed`; log shows status `403` | Vault: token invalid. Azure: access not granted (section 4) |
| `Key creation failed`; log shows status `404` | Vault: KV (or Transit for `vault-transit`) not enabled; run `setup_vault.sh` or `enable-v2.sh` |
| Signing error mentions migration (`No signing key registered`, `must be migrated`) | DID created before switching to Transit or Azure. Use `vault-kv` for it; no migration tool ships with this release |
| Fails after Vault restart | Unseal Vault |

## 8. Audit log and rollback

**Audit log.** Every signing attempt adds a row to the `SigningAuditLog` table: key, DID, caller, purpose, payload SHA-256 and outcome. Payloads are not stored. If the row cannot be written, the signature is not returned. The table only grows; prune it to your retention policy, for example:

```sql
DELETE FROM "SigningAuditLog" WHERE "createdAt" < now() - interval '1 year';
```

**Rolling back to v2.1.** Back up Postgres and Vault before upgrading. v2.1 runs on the upgraded database and signs with every key created before the upgrade. Keys created after it (new DIDs, and a DID's first JWT key) are stored differently: v2.1 verifies their signatures but cannot sign with them. To return fully to the pre-upgrade state, restore the backups.
