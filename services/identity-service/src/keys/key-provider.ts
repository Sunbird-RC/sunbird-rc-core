import type { JWK } from 'jose';

// RSA: only vault-kv, so DIDs with v2.1 RsaVerificationKey2018 keys keep working.
export type KeyAlgorithm = 'Ed25519' | 'P-256' | 'RSA';
export const KEY_ALGORITHMS: KeyAlgorithm[] = ['Ed25519', 'P-256', 'RSA'];
export const KEY_PROVIDER = Symbol('KEY_PROVIDER');

// A key stored before this release that a provider can sign with in place (KEY_PROVIDER=vault-kv).
export interface LegacyKey {
  id: string;            // verification method id, e.g. did:rcw:...#key-0
  keyRef: string;
  algorithm: KeyAlgorithm;
}

// A signing boundary. Implementations MUST NOT return or log private key material.
// Ed25519: sign() is PureEdDSA over `data`, returns 64 raw bytes.
// P-256:   sign() is ECDSA over SHA-256(data), returns 64-byte IEEE-P1363 r||s.
// RSA:     sign() is RSASSA-PSS over SHA-256(data), salt length 32 (JWS PS256), as RsaSignature2018 uses.
export interface KeyProvider {
  readonly name: string;
  capabilities(): Promise<KeyAlgorithm[]>;
  createKey(keyRef: string, alg: KeyAlgorithm): Promise<JWK>;
  getPublicKey(keyRef: string, alg: KeyAlgorithm): Promise<JWK>;
  sign(keyRef: string, alg: KeyAlgorithm, data: Uint8Array): Promise<Uint8Array>;
  // Optional: import an existing private key (PKCS#8 DER) for migration.
  importKey?(keyRef: string, alg: KeyAlgorithm, pkcs8Der: Buffer): Promise<JWK>;
  // Optional: keys a DID already has in this provider's store but not yet in the key registry.
  legacyKeys?(did: string): Promise<LegacyKey[]>;
}
