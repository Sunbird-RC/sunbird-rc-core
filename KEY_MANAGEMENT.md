# Signing Key Management Setup

identity-service signs credentials with issuer keys kept in a key management system (KMS). Keys are created inside the KMS and never leave it. Pick a provider, set its environment variables, restart identity-service.

## 1. Choose a provider

| Provider | `KEY_PROVIDER` | Key types |
|---|---|---|
| HashiCorp Vault Transit | `vault-transit` (default) | Ed25519, P-256 |
| Azure Key Vault (Standard, Premium) or Managed HSM | `azure-keyvault` | P-256 only |
| Your own (AWS KMS, GCP KMS, …) | `custom` | Your choice |

## 2. Vault Transit (default)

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

**Access:** give the login identity read, create and sign on keys only.

```bash
# Key Vault
az role definition create --role-definition '{
  "Name": "Sunbird RC Signing Key User", "Actions": [], "NotDataActions": [],
  "DataActions": ["Microsoft.KeyVault/vaults/keys/read",
                  "Microsoft.KeyVault/vaults/keys/create/action",
                  "Microsoft.KeyVault/vaults/keys/sign/action"],
  "AssignableScopes": ["/subscriptions/<subscription-id>"]}'
az role assignment create --role "Sunbird RC Signing Key User" --assignee <app-or-principal-id> \
  --scope "$(az keyvault show -n <name> --query id -o tsv)"

# Managed HSM
az keyvault role assignment create --hsm-name <name> --role "Managed HSM Crypto User" \
  --assignee <app-or-principal-id> --scope /keys
```

On Azure, JSON-LD credentials are signed with the ECDSA cryptosuite (`ecdsa-rdfc-2019`, P-256); JWT, SD-JWT and mdoc work as on Vault.

## 4. Custom provider

Set `KEY_PROVIDER=custom` and `KEY_PROVIDER_MODULE=/absolute/path/provider.js`. The module exports `createProvider(env)` returning the interface in `services/identity-service/src/keys/key-provider.ts`. Test it with `services/identity-service/src/keys/testing/key-provider.contract.ts`.

## 5. Check it works

1. Start identity-service. Log shows `Signing keys held by KEY_PROVIDER '<provider>'`.
2. `POST /did/generate` returns a DID document with `#key-0`.
3. Issue and verify a credential.

| Startup error | Fix |
|---|---|
| `... is required` | Set the named variable |
| `does not support: Ed25519` | Azure: `REQUIRED_KEY_ALGORITHMS=P-256` |
| `Default key type ... is not supported` | Azure: `SIGNING_ALGORITHM=JsonWebSignature2020` |
| `403` when creating a DID | Vault: token invalid or Transit not enabled. Azure: role not assigned |
| Fails after Vault restart | Unseal Vault |
