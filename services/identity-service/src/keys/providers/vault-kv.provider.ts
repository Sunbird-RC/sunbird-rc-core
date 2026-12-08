import axios, { AxiosInstance } from 'axios';
import * as crypto from 'crypto';
import type { JWK } from 'jose';
import { KeyAlgorithm, KeyProvider, LegacyKey } from '../key-provider';
import { base58Decode } from '../encoding';

// Private keys stored in Vault KV v2 and used inside identity-service, as in v2.1 (KEY_PROVIDER=vault-kv).
// Unlike the other providers, private keys enter this process; they are never returned or logged.
//
// Secrets, under <path>:
//   <did>     v2.1 layout: { "<did>#key-0": { privateKeyMultibase | privateKeyBase58 | privateKeyPem | privateKeyJwk }, "<did>#jwt-key-1": {...} }
//             keyRef = the verification method id
//   <keyRef>  keys created by this provider: { privateKeyJwk }
export interface KvStore {
  read(name: string): Promise<Record<string, any> | null>;
  write(name: string, data: Record<string, any>): Promise<void>;
}

// Secret names come from DIDs and key refs. A '/' nests the secret under the base path, as v2.1 stored DIDs with '/'
// in their id; anything that could leave the base path or change the URL is rejected.
const isUnsafeName = (name: string) => /[\\?#]/.test(name) || name.split('/').some((s) => s === '' || s === '.' || s === '..');

export class VaultKvStore implements KvStore {
  private readonly http: AxiosInstance;

  constructor(opts: { baseUrl: string; token: string; mount?: string; path?: string; timeoutMs?: number; proxy?: boolean }) {
    const path = (opts.path || 'rcw/identity/private_keys').replace(/^\/|\/$/g, '');
    this.http = axios.create({
      baseURL: `${opts.baseUrl.replace(/\/$/, '')}/${opts.mount || 'kv'}/data/${path}`,
      headers: { 'X-Vault-Token': opts.token },
      timeout: opts.timeoutMs || 5000,
      ...(opts.proxy ? {} : { proxy: false }), // as v2.1: HTTP(S)_PROXY is used only with VAULT_PROXY=true
    });
  }

  async read(name: string) {
    if (isUnsafeName(name)) return null;
    try {
      const { data } = await this.http.get(`/${name}`);
      return data?.data?.data ?? null;
    } catch (err: any) {
      if (err?.response?.status === 404) return null;
      throw new Error(`Vault KV read failed (${err?.response?.status ?? err?.code ?? 'error'})`);
    }
  }

  async write(name: string, data: Record<string, any>) {
    if (isUnsafeName(name)) throw new Error(`Invalid Vault KV secret name '${name}'`);
    try {
      await this.http.post(`/${name}`, { data });
    } catch (err: any) {
      throw new Error(`Vault KV write failed (${err?.response?.status ?? err?.code ?? 'error'})`);
    }
  }
}

// PKCS#8 wrapper for a raw 32-byte Ed25519 seed.
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

export class VaultKvProvider implements KeyProvider {
  readonly name = 'vault-kv';

  constructor(private readonly store: KvStore) {}

  async capabilities(): Promise<KeyAlgorithm[]> {
    return ['Ed25519', 'P-256', 'RSA'];
  }

  async createKey(keyRef: string, alg: KeyAlgorithm): Promise<JWK> {
    const { privateKey } = alg === 'Ed25519'
      ? crypto.generateKeyPairSync('ed25519')
      : alg === 'RSA'
        ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) // v2.1's RSA key size
        : crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await this.store.write(keyRef, { privateKeyJwk: privateKey.export({ format: 'jwk' }) });
    return publicJwk(privateKey);
  }

  async getPublicKey(keyRef: string, alg: KeyAlgorithm): Promise<JWK> {
    return publicJwk(await this.privateKey(keyRef, alg));
  }

  async sign(keyRef: string, alg: KeyAlgorithm, data: Uint8Array): Promise<Uint8Array> {
    const key = await this.privateKey(keyRef, alg);
    const sig = alg === 'Ed25519'
      ? crypto.sign(null, Buffer.from(data), key)
      : alg === 'RSA'
        ? crypto.sign('sha256', Buffer.from(data), {
            key, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST,
          })
        : crypto.sign('sha256', Buffer.from(data), { key, dsaEncoding: 'ieee-p1363' } as any);
    return new Uint8Array(sig);
  }

  // The keys v2.1 stored for a DID.
  async legacyKeys(did: string): Promise<LegacyKey[]> {
    const secret = await this.store.read(did);
    return Object.entries(secret || {})
      .filter(([id]) => id.startsWith(`${did}#`))
      .map(([id, material]) => ({ id, keyRef: id, algorithm: algorithmOf(material) }))
      .filter((k): k is LegacyKey => k.algorithm !== null);
  }

  private async privateKey(keyRef: string, alg: KeyAlgorithm): Promise<crypto.KeyObject> {
    const hash = keyRef.indexOf('#');
    const material = hash > 0 ? (await this.store.read(keyRef.slice(0, hash)))?.[keyRef] : await this.store.read(keyRef);
    if (!material) throw new Error(`Key '${keyRef}' not found in Vault KV`);
    if (algorithmOf(material) !== alg) throw new Error(`Key '${keyRef}' is not ${alg}`);
    return toKeyObject(material);
  }
}

function algorithmOf(material: any): KeyAlgorithm | null {
  if (material?.privateKeyMultibase || material?.privateKeyBase58) return 'Ed25519';
  if (material?.privateKeyPem || material?.privateKeyJwk?.kty === 'RSA') return 'RSA';
  const crv = material?.privateKeyJwk?.crv;
  return crv === 'Ed25519' ? 'Ed25519' : crv === 'P-256' ? 'P-256' : null;
}

function toKeyObject(material: any): crypto.KeyObject {
  if (material.privateKeyJwk) return crypto.createPrivateKey({ key: material.privateKeyJwk, format: 'jwk' } as any);
  if (material.privateKeyPem) return crypto.createPrivateKey(material.privateKeyPem);
  // Ed25519VerificationKey2020: 'z' + base58(0x80 0x26 || seed || public key); 2018: base58(seed || public key).
  const bytes = material.privateKeyMultibase
    ? base58Decode(String(material.privateKeyMultibase).slice(1)).slice(2)
    : base58Decode(material.privateKeyBase58);
  const seed = Buffer.from(bytes.slice(0, 32));
  return crypto.createPrivateKey({ key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]), format: 'der', type: 'pkcs8' });
}

function publicJwk(privateKey: crypto.KeyObject): JWK {
  const { kty, crv, x, y, n, e } = crypto.createPublicKey(privateKey).export({ format: 'jwk' }) as JWK;
  if (kty === 'RSA') return { kty, n, e };
  return y ? { kty, crv, x, y } : { kty, crv, x };
}
