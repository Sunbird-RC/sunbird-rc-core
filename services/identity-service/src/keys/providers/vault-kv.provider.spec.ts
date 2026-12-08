import * as jose from 'jose';
import * as crypto from 'crypto';
import * as jsigs2 from 'jsonld-signatures';
import { RSAKeyPair } from 'crypto-ld';
import { importOnce } from '../../utils/esm-import';
import VcService from '../../vc/vc.service';
import { JwtSignerService } from '../../vc/jwt.service';
import { DidService } from '../../did/did.service';
import { PrismaService } from '../../utils/prisma.service';
import { createPrismaServiceOrMock } from '../../utils/test-infra.util';
import { createTestSigning } from '../testing/test-signing.util';
import { describeKeyProviderContract, verifyWithJwk } from '../testing/key-provider.contract';
import { publicJwkFromVerificationMethod } from '../verification-method';
import { KvStore, VaultKvProvider, VaultKvStore } from './vault-kv.provider';

class MemoryKvStore implements KvStore {
  readonly secrets = new Map<string, Record<string, any>>();
  async read(name: string) { return this.secrets.get(name) ?? null; }
  async write(name: string, data: Record<string, any>) { this.secrets.set(name, data); }
}

// A DID as v2.1 created it: DID document in the database, private keys in Vault KV under the DID.
// v2.1 DIDs have one key-0; with2018 adds a second (2018-format) Ed25519 key to cover that encoding too.
async function v21Did(store: MemoryKvStore, did: string, with2018 = true) {
  const { Ed25519VerificationKey2020 } = await importOnce('@digitalbazaar/ed25519-verification-key-2020');
  const { Ed25519VerificationKey2018 } = await importOnce('@digitalbazaar/ed25519-verification-key-2018');
  const key2020 = await Ed25519VerificationKey2020.generate({ id: `${did}#key-0`, controller: did });
  const { privateKeyMultibase, ...vm2020 } = key2020.export({ publicKey: true, privateKey: true, includeContext: true });
  const key2018 = await Ed25519VerificationKey2018.generate({ id: `${did}#key-2018`, controller: did });
  const { privateKeyBase58, ...vm2018 } = key2018.export({ publicKey: true, privateKey: true, includeContext: true });
  const { publicKey, privateKey } = await jose.generateKeyPair('ES256', { extractable: true });
  const rsaKey = await RSAKeyPair.generate({ id: `${did}#rsa`, controller: did });
  const { privateKeyPem: rsaPem, ...vmRsa } = await rsaKey.export();
  const jwtKid = `${did}#jwt-key-1`;
  const vmJwt = { id: jwtKid, type: 'JsonWebKey2020', controller: did, publicKeyJwk: { ...(await jose.exportJWK(publicKey)), alg: 'ES256', use: 'sig', kid: jwtKid } };
  store.secrets.set(did, {
    [vm2020.id]: { privateKeyMultibase },
    ...(with2018 ? { [vm2018.id]: { privateKeyBase58 } } : {}),
    [jwtKid]: { privateKeyJwk: await jose.exportJWK(privateKey) },
    [vmRsa.id]: { privateKeyPem: rsaPem },
  });
  const doc = {
    '@context': ['https://www.w3.org/ns/did/v1'],
    id: did,
    verificationMethod: with2018 ? [vm2020, vm2018, vmJwt] : [vm2020, vmJwt],
    authentication: [vm2020.id, jwtKid],
    assertionMethod: with2018 ? [vm2020.id, vm2018.id, jwtKid] : [vm2020.id, jwtKid],
  };
  return { doc, vm2020, vm2018, vmJwt, vmRsa };
}

describeKeyProviderContract('vault-kv (in-memory KV)', async () => new VaultKvProvider(new MemoryKvStore()));

describe('VaultKvStore', () => {
  // Nothing listens on this address: a request would fail, so null means no request was made.
  const store = new VaultKvStore({ baseUrl: 'http://127.0.0.1:1', token: 't' });

  it.each(['../other', 'did:rcw:a/../b', 'did:rcw:a//b', '/did:rcw:a', 'did:rcw:a/', 'did:rcw:a?x', 'a\\b', '..'])('never sends a request for the unsafe name %s', async (name) => {
    expect(await store.read(name)).toBeNull();
    await expect(store.write(name, {})).rejects.toThrow('Invalid Vault KV secret name');
  });

  it('reads DIDs with a / in their id at the nested path v2.1 used', async () => {
    // The request is made (and fails, as nothing listens), unlike for an unsafe name.
    await expect(store.read('did:rcw:org/unit-1')).rejects.toThrow('Vault KV read failed');
  });
});

describe('VaultKvProvider with keys stored by v2.1', () => {
  const data = new TextEncoder().encode('payload');

  it('lists a v2.1 DID\'s Ed25519, P-256 and RSA keys', async () => {
    const store = new MemoryKvStore();
    const { vm2020, vm2018, vmJwt, vmRsa } = await v21Did(store, 'did:rcw:list');
    const keys = await new VaultKvProvider(store).legacyKeys('did:rcw:list');
    expect(keys).toEqual([
      { id: vm2020.id, keyRef: vm2020.id, algorithm: 'Ed25519' },
      { id: vm2018.id, keyRef: vm2018.id, algorithm: 'Ed25519' },
      { id: vmJwt.id, keyRef: vmJwt.id, algorithm: 'P-256' },
      { id: vmRsa.id, keyRef: vmRsa.id, algorithm: 'RSA' },
    ]);
    expect(await new VaultKvProvider(store).legacyKeys('did:rcw:unknown')).toEqual([]);
  });

  it('signs with each v2.1 key format; signatures verify against the published public keys', async () => {
    const store = new MemoryKvStore();
    const { vm2020, vm2018, vmJwt, vmRsa } = await v21Did(store, 'did:rcw:formats');
    const provider = new VaultKvProvider(store);
    const rsaJwk = crypto.createPublicKey(vmRsa.publicKeyPem).export({ format: 'jwk' }) as any;
    expect(verifyWithJwk('RSA', rsaJwk, data, await provider.sign(vmRsa.id, 'RSA', data))).toBe(true);
    for (const [vm, alg] of [[vm2020, 'Ed25519'], [vm2018, 'Ed25519'], [vmJwt, 'P-256']] as const) {
      const sig = await provider.sign(vm.id, alg, data);
      expect(verifyWithJwk(alg, publicJwkFromVerificationMethod(vm), data, sig)).toBe(true);
      expect(await provider.getPublicKey(vm.id, alg)).toEqual(publicJwkFromVerificationMethod(vm));
    }
  });

  it('refuses a key that is missing or of another algorithm', async () => {
    const store = new MemoryKvStore();
    const { vm2020 } = await v21Did(store, 'did:rcw:wrong');
    const provider = new VaultKvProvider(store);
    await expect(provider.sign(vm2020.id, 'P-256', data)).rejects.toThrow('is not P-256');
    await expect(provider.sign('did:rcw:wrong#nope', 'Ed25519', data)).rejects.toThrow('not found in Vault KV');
  });
});

describe('KEY_PROVIDER=vault-kv end to end (registry, JSON-LD, JWT)', () => {
  let prisma: PrismaService;
  let store: MemoryKvStore;
  let t: ReturnType<typeof createTestSigning>;
  let didService: DidService;
  let vc: VcService;
  let jwt: JwtSignerService;

  const payload = { '@context': { name: 'http://schema.org/name' }, name: 'Hello!' };

  beforeAll(async () => {
    prisma = await createPrismaServiceOrMock();
    store = new MemoryKvStore();
    t = createTestSigning(prisma, new VaultKvProvider(store));
    didService = new DidService(prisma, t.signing);
    vc = new VcService(prisma, didService, t.signing, t.registry);
    await vc.init();
    jwt = new JwtSignerService(prisma, didService, t.signing, t.registry);
  });

  it('a v2.1 DID signs JSON-LD and JWT without migration; its keys are registered and audited on first use', async () => {
    const did = `did:rcw:v21-${Date.now()}`;
    const { doc } = await v21Did(store, did, false);
    await prisma.identity.create({ data: { id: did, didDoc: JSON.stringify(doc) } });
    expect(await t.registry.listByDid(did)).toEqual([]);

    const signed: any = await vc.sign(did, payload);
    expect(signed.proof).toMatchObject({ type: 'Ed25519Signature2020', verificationMethod: `${did}#key-0` });
    expect(await vc.verify(did, signed)).toBe(true);

    const token = await jwt.signJwt(did, { sub: 'holder' });
    expect(jose.decodeProtectedHeader(token).kid).toBe(`${did}#jwt-key-1`);
    expect((await jwt.verifyJwt(token, did)).verified).toBe(true);

    const rows = await t.registry.listByDid(did);
    expect(rows.map((r) => [r.id, r.provider, r.algorithm, r.status]).sort()).toEqual([
      [`${did}#jwt-key-1`, 'vault-kv', 'P-256', 'ACTIVE'],
      [`${did}#key-0`, 'vault-kv', 'Ed25519', 'ACTIVE'],
      [`${did}#rsa`, 'vault-kv', 'RSA', 'ACTIVE'],
    ]);
    const audit = await prisma.signingAuditLog.findMany({ where: { did } });
    expect(audit.map((a: any) => [a.purpose, a.outcome]).sort()).toEqual([['jwt', 'SIGNED'], ['ldp_vc', 'SIGNED']]);
  });

  it('reports a failure to register a v2.1 key instead of treating the DID as unmigrated', async () => {
    const did = `did:rcw:v21-dbdown-${Date.now()}`;
    const { doc } = await v21Did(store, did, false);
    await prisma.identity.create({ data: { id: did, didDoc: JSON.stringify(doc) } });
    jest.spyOn(t.registry, 'register').mockRejectedValueOnce(new Error('db down'));
    await expect(vc.sign(did, payload)).rejects.toThrow('db down');
    jest.restoreAllMocks();
  });

  it('creates new DIDs with keys stored in Vault KV', async () => {
    const created = await didService.generateDID({ alsoKnownAs: [], services: [], method: 'rcw' });
    const row = await t.registry.findById(`${created.id}#key-0`);
    expect(row).toMatchObject({ provider: 'vault-kv', algorithm: 'Ed25519' });
    expect(store.secrets.get(row.keyRef)?.privateKeyJwk?.crv).toBe('Ed25519');
    const signed: any = await vc.sign(created.id, payload);
    expect(await vc.verify(created.id, signed)).toBe(true);
  });

  // A DID as v2.1 created it with keyPairType RsaVerificationKey2018 (crypto-ld RSAKeyPair, private key in Vault KV).
  async function v21RsaDid() {
    const did = `did:rcw:rsa-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const key = await RSAKeyPair.generate({ id: `${did}#key-0`, controller: did });
    const { privateKeyPem, ...vm } = await key.export();
    store.secrets.set(did, { [vm.id]: { privateKeyPem } });
    const doc = { '@context': ['https://www.w3.org/ns/did/v1'], id: did, verificationMethod: [vm], authentication: [vm.id], assertionMethod: [vm.id] };
    await prisma.identity.create({ data: { id: did, didDoc: JSON.stringify(doc) } });
    return { did, key };
  }

  it('signs for a v2.1 RSA issuer with the v2.1 RsaSignature2018 proof', async () => {
    const { did } = await v21RsaDid();
    const signed: any = await vc.sign(did, payload);
    expect(signed.proof).toMatchObject({ type: 'RsaSignature2018', verificationMethod: `${did}#key-0` });
    expect(signed.proof.jws).toMatch(/^eyJhbGciOiJQUzI1NiIs/); // {"alg":"PS256",...
    expect(await vc.verify(did, signed)).toBe(true);
    expect(await vc.verify(did, { ...signed, name: 'changed' })).toBe(false);
  });

  it('still verifies an RsaSignature2018 proof signed by v2.1', async () => {
    const { did, key } = await v21RsaDid();
    const doc = JSON.parse((await prisma.identity.findUnique({ where: { id: did } })).didDoc as string);
    const signed = await jsigs2.sign({ ...payload }, {
      purpose: new (jsigs2 as any).purposes.AssertionProofPurpose(),
      suite: new (jsigs2 as any).suites.RsaSignature2018({ key }),
      documentLoader: vc.getDocumentLoader(doc),
      addSuiteContext: true,
      compactProof: false,
    } as any);
    expect(await vc.verify(did, signed)).toBe(true);
  });

  it('keeps RsaSignature2018 for an RSA issuer that also has a JWT key', async () => {
    const { did } = await v21RsaDid();
    await jwt.signJwt(did, { sub: 'x' }); // adds the P-256 #jwt-key-1
    const signed: any = await vc.sign(did, payload);
    expect(signed.proof).toMatchObject({ type: 'RsaSignature2018', verificationMethod: `${did}#key-0` });
    expect(await vc.verify(did, signed)).toBe(true);
  });

  it('refuses an existing DID id before creating a key, so the DID keeps its key', async () => {
    const { did } = await v21RsaDid(); // not yet in the key registry
    await expect(didService.generateDID({ id: did, alsoKnownAs: [], services: [] } as any)).rejects.toThrow('Error writing DID to database');
    expect(await t.registry.findById(`${did}#key-0`)).toMatchObject({ keyRef: `${did}#key-0`, algorithm: 'RSA' });
    expect((await vc.sign(did, payload) as any).proof.type).toBe('RsaSignature2018');
  });

  it('creates new RsaVerificationKey2018 DIDs, as v2.1 did', async () => {
    const created = await didService.generateDID({
      alsoKnownAs: [], services: [], method: 'rcw', keyPairType: 'RsaVerificationKey2018' as any,
    });
    expect(created.verificationMethod[0]).toMatchObject({ type: 'RsaVerificationKey2018', id: `${created.id}#key-0` });
    expect(created.verificationMethod[0].publicKeyPem).toMatch(/^-----BEGIN PUBLIC KEY-----/);
    const row = await t.registry.findById(`${created.id}#key-0`);
    expect(row).toMatchObject({ provider: 'vault-kv', algorithm: 'RSA' });
    const signed: any = await vc.sign(created.id, payload);
    expect(signed.proof.type).toBe('RsaSignature2018');
    expect(await vc.verify(created.id, signed)).toBe(true);
  });
});
