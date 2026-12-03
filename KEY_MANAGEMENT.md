# Signing Key Management Setup

identity-service signs credentials with issuer keys held by a key provider. The default, `vault-kv`, works as v2.1 did. `vault-transit` and `azure-keyvault` create keys inside the KMS and never let them leave it. Pick a provider, set its environment variables, restart identity-service.

## 1. Choose a provider

| Provider | `KEY_PROVIDER` | Key types |
|---|---|---|
| HashiCorp Vault Transit | `vault-transit` | Ed25519, P-256 |
| Azure Key Vault (Standard, Premium) or Managed HSM | `azure-keyvault` | P-256 only |
| HashiCorp Vault KV: keys used inside identity-service, as in v2.1 | `vault-kv` (default) | Ed25519, P-256 |
| Your own (AWS KMS, GCP KMS, …) | `custom` | Your choice |

Upgrading from v2.1: `vault-kv` (the default) signs with the keys v2.1 stored, with no key migration. Every other provider needs the v2.1 keys migrated first. JSON-LD proofs follow the key type as in v2.1: `Ed25519VerificationKey2020` and `2018` keys keep `Ed25519Signature2020` and `2018` proofs; `Multikey` and P-256 keys use Data Integrity (`eddsa-rdfc-2022`, `ecdsa-rdfc-2019`).

Authority checks are off by default, as in v2.1. With `ENFORCE_KEY_AUTHORITY=true`, a key created by a caller whose token carries an authority (claim `AUTHORITY_CLAIM`, default `authority`) signs only for callers with the same authority.

## 2. Vault Transit

```bash
VAULT_BASE_URL=http://vault:8200/v1
VAULT_TOKEN=<token>
VAULT_TRANSIT_MOUNT=transit    # optional
```

**Docker Compose:** `setup_vault.sh` or `enable-v2.sh` enables Transit and writes `VAULT_TOKEN` to `.env`.

**Kubernetes:** enable Transit once (`vault secrets enable transit`) and store the token as a Kubernetes Secret.

## 3. Azure Key Vault / Managed HSM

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

On Azure, JSON-LD credentials are signed with the ECDSA cryptosuite (`ecdsa-rdfc-2019`, P-256); JWT, SD-JWT and mdoc work as on Vault.

## 4. Vault KV (default)

```bash
KEY_PROVIDER=vault-kv
VAULT_BASE_URL=http://vault:8200/v1
VAULT_TOKEN=<token>                     # read and write on the KV path
VAULT_KV_MOUNT=kv                       # optional; replaces v2.1's VAULT_ROOT_PATH, so set the same value if you changed it
VAULT_KV_PATH=rcw/identity/private_keys # optional; the v2.1 location
```

Private keys are read from KV and used inside identity-service, so this provider does not keep keys inside a signing boundary; identity-service logs a warning at startup. Existing v2.1 DIDs sign with their keys as they are; new DIDs get keys stored in KV. Audit and authority checks apply as with other providers. RSA keys cannot sign.

**Docker Compose:** `setup_vault.sh` and `enable-v2.sh` enable the KV engine unless `KEY_PROVIDER` in `.env` names another provider.

## 5. Custom provider

Set `KEY_PROVIDER=custom` and `KEY_PROVIDER_MODULE=/absolute/path/provider.js`, a path inside the identity-service container (on Docker Compose, mount the file into it). The module exports `createProvider(env)` returning the interface in `services/identity-service/src/keys/key-provider.ts`. Test it with `services/identity-service/src/keys/testing/key-provider.contract.ts`.

## 6. Check it works

1. Start identity-service. Log shows `Signing keys held by KEY_PROVIDER '<provider>'`.
2. `POST /did/generate` returns a DID document with `#key-0`.
3. Issue and verify a credential.

| Startup error | Fix |
|---|---|
| `... is required` | Set the named variable |
| `does not support: Ed25519` | Azure: `REQUIRED_KEY_ALGORITHMS=P-256` |
| `Default key type ... is not supported` | Azure: `SIGNING_ALGORITHM=JsonWebSignature2020` |
| `Key creation failed`; log shows status `403` | Vault: token invalid. Azure: role not assigned |
| `Key creation failed`; log shows status `404` | Vault: Transit (KV for `vault-kv`) not enabled; run `setup_vault.sh` or `enable-v2.sh` |
| Fails after Vault restart | Unseal Vault |
