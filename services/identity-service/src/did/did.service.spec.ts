import { ConflictException } from '@nestjs/common';
import { DidService } from './did.service';
import { PrismaService } from '../utils/prisma.service';
import { createPrismaServiceOrMock } from '../utils/test-infra.util';
import { createTestSigning, settle } from '../keys/testing/test-signing.util';
import { GenerateDidDTO, VerificationKeyType } from './dtos/GenerateDidRequest.dto';

describe('DidService', () => {
  let service: DidService;
  let doc: GenerateDidDTO;
  let prisma: PrismaService;
  let t: ReturnType<typeof createTestSigning>;

  const defaultDoc: GenerateDidDTO = {
    alsoKnownAs: ['C4GT', 'https://www.codeforgovtech.in/'],
    services: [
      {
        id: 'C4GT',
        type: 'IdentityHub',
        serviceEndpoint: {
          '@context': 'schema.c4gt.acknowledgment',
          '@type': 'UserServiceEndpoint',
          instance: ['https://www.codeforgovtech.in'],
        },
      },
    ],
    method: 'C4GT',
  };

  beforeEach(async () => {
    doc = JSON.parse(JSON.stringify(defaultDoc));
    prisma = await createPrismaServiceOrMock();
    t = createTestSigning(prisma);
    service = new DidService(prisma, t.signing, t.registry);
    service.signingAlgorithm = 'Ed25519Signature2020';
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('gives new DIDs an Ed25519 Multikey with SIGNING_ALGORITHM=eddsa-rdfc-2022', async () => {
    service.signingAlgorithm = 'eddsa-rdfc-2022';
    const result = await service.generateDID(doc);
    expect(result.verificationMethod[0]).toMatchObject({ '@context': 'https://w3id.org/security/multikey/v1', type: 'Multikey' });
    expect(result.verificationMethod[0].publicKeyMultibase.startsWith('z6Mk')).toBe(true);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('generates no key pair when withKey is false', async () => {
    doc.withKey = false;
    const result = await service.generateDID(doc);
    expect(result.id.split(':')[1]).toEqual('C4GT');
    expect(result.alsoKnownAs).toEqual(doc.alsoKnownAs);
    expect(result.verificationMethod).toBeUndefined();
    expect(result.authentication).toBeUndefined();
    expect(result.assertionMethod).toBeUndefined();
    expect(await t.registry.listByDid(result.id)).toHaveLength(0);
  });

  it('treats withKey sent as the string "false" the same as false', async () => {
    (doc as any).withKey = 'false';
    const result = await service.generateDID(doc);
    expect(result.verificationMethod).toBeUndefined();
    expect(await t.registry.listByDid(result.id)).toHaveLength(0);
  });

  it('should generate a DID with a custom method', async () => {
    const result = await service.generateDID(doc);
    expect(result).toBeDefined();
    expect(result.verificationMethod).toBeDefined();
    expect(result.verificationMethod[0].publicKeyMultibase).toBeDefined();
    expect(result.id.split(':')[1]).toEqual('C4GT');

    const stored = await prisma.identity.findUnique({ where: { id: result.id } });
    expect(stored).toBeDefined();
    expect(JSON.parse(stored.didDoc as string).id).toEqual(result.id);
  });

  it('gives new DIDs the v2.1 Ed25519VerificationKey2020 key when SIGNING_ALGORITHM is unset', async () => {
    service.signingAlgorithm = undefined;
    const result = await service.generateDID(doc);
    expect(result.verificationMethod[0].type).toBe('Ed25519VerificationKey2020');
    expect((await t.registry.findById(`${result.id}#key-0`)).algorithm).toBe('Ed25519');
  });

  it('should generate a DID with a default method', async () => {
    delete doc.method;
    const result = await service.generateDID(doc);
    expect(result).toBeDefined();
    expect(result.verificationMethod).toBeDefined();
    expect(result.verificationMethod[0].publicKeyMultibase).toBeDefined();
    expect(result.id.split(':')[1]).toEqual('rcw');
  });

  it('should generate a web DID with a given base url and verification key', async () => {
    doc.method = 'web';
    doc.webDidBaseUrl = 'https://registry.dev.example.com/identity';
    doc.keyPairType = VerificationKeyType.Ed25519VerificationKey2018;
    const result = await service.generateDID(doc);
    expect(result).toBeDefined();
    expect(result.id).toMatch(/did:web:registry.dev.example.com:*/i);
    expect(result.verificationMethod).toBeDefined();
    expect(result.verificationMethod[0].type).toStrictEqual(VerificationKeyType.Ed25519VerificationKey2018.toString());
  });

  it('rejects RsaVerificationKey2018 keys when the key provider has no RSA (only vault-kv has)', async () => {
    doc.method = 'abc';
    doc.keyPairType = VerificationKeyType.RsaVerificationKey2018;
    await expect(service.generateDID(doc)).rejects.toThrow("does not support RSA keys");
  });

  it('should generate a DID with a given ID', async () => {
    doc.method = 'web';
    doc.id = `did:web:abc.com:given:${Date.now()}`;
    const result = await service.generateDID(doc);
    expect(result).toBeDefined();
    expect(result.id).toMatch(doc.id);
  });

  it('should generate a DID with an EC/JsonWebKey2020 verification key (mdoc)', async () => {
    doc.method = 'abc';
    doc.keyPairType = VerificationKeyType.JsonWebKey2020;
    const result = await service.generateDID(doc);
    expect(result).toBeDefined();
    expect(result.verificationMethod).toBeDefined();
    expect(result.verificationMethod[0].type).toStrictEqual('JsonWebKey2020');
    expect(result.verificationMethod[0].publicKeyJwk).toBeDefined();
  });

  it('throws InternalServerErrorException when persisting the DID to the database fails', async () => {
    jest.spyOn(prisma.identity, 'create').mockRejectedValueOnce(new Error('db down'));
    await expect(service.generateDID(doc)).rejects.toThrow('Error writing DID to database');
  });

  it('fails without storing a DID when the key provider cannot create the key', async () => {
    jest.spyOn(t.provider, 'createKey').mockRejectedValueOnce(new Error('key provider down'));
    doc.id = `did:c4gt:provider-down-${Date.now()}`;
    await expect(service.generateDID(doc)).rejects.toThrow('Key creation failed');
    expect(await prisma.identity.findUnique({ where: { id: doc.id } })).toBeNull();
  });

  it('removes the key record when the DID cannot be stored', async () => {
    jest.spyOn(prisma.identity, 'create').mockRejectedValueOnce(new Error('db down'));
    doc.id = `did:c4gt:db-down-${Date.now()}`;
    await expect(service.generateDID(doc)).rejects.toThrow('Error writing DID to database');
    expect(await t.registry.findById(`${doc.id}#key-0`)).toBeNull();
  });

  it('creates the key in the provider, registers it and publishes only the public key', async () => {
    const result = await service.generateDID(doc);
    const keyId = `${result.id}#key-0`;
    expect(result.verificationMethod[0].id).toBe(keyId);
    expect(JSON.stringify(result)).not.toMatch(/privateKey/);
    expect(await t.registry.findById(keyId)).toMatchObject({ did: result.id, algorithm: 'Ed25519', status: 'ACTIVE' });
  });

  it('registers P-256 keys for JsonWebKey2020', async () => {
    doc.keyPairType = VerificationKeyType.JsonWebKey2020;
    const result = await service.generateDID(doc);
    expect(result.verificationMethod[0].publicKeyJwk.crv).toBe('P-256');
    expect((await t.registry.findById(`${result.id}#key-0`)).algorithm).toBe('P-256');
  });

  it('records the caller token authority on the key', async () => {
    const result = await service.generateDID(doc, { authority: 'moe' });
    expect((await t.registry.findById(`${result.id}#key-0`)).authority).toBe('moe');
  });

  it('resolve a DID', async () => {
    const generated = await service.generateDID(doc);

    const resolvedDid = await service.resolveDID(generated.id);
    expect(resolvedDid).toBeDefined();
    expect(resolvedDid.id).toEqual(generated.id);
    expect(resolvedDid).toEqual(generated);

    await expect(service.resolveDID('did:abc:efg:hij')).rejects.toThrow('DID: did:abc:efg:hij not found');
  });

  it('throws InternalServerErrorException when the Prisma read fails during resolve', async () => {
    jest.spyOn(prisma.identity, 'findUnique').mockRejectedValueOnce(new Error('db down'));
    await expect(service.resolveDID('did:x')).rejects.toThrow('Error fetching DID: did:x from db');
  });

  it('resolve a web DID for given id', async () => {
    service.webDidPrefix = 'did:web:abc.com:resolveweb:';
    doc.method = 'web';
    const generated = await service.generateDID(doc);

    const resolvedDid = await service.resolveWebDID(generated.id.split(service.webDidPrefix)[1]);
    expect(resolvedDid).toBeDefined();
    expect(resolvedDid.id).toEqual(generated.id);
    expect(resolvedDid).toEqual(generated);
  });

  it('generate web did id test', () => {
    service.webDidPrefix = 'did:web:example.com:identity:';
    const didId = service.generateDidUri('web');
    expect(didId).toBeDefined();
    expect(didId).toContain('did:web:example.com:identity');
  });

  it('get web did id for id test', () => {
    service.webDidPrefix = 'did:web:example.com:identity:';
    const didId = service.getWebDidIdForId('abc');
    expect(didId).toBeDefined();
    expect(didId).toEqual('did:web:example.com:identity:abc');
  });

  it('should generate a DID with a web method', async () => {
    service.webDidPrefix = 'did:web:example.com:identity:';
    const result = await service.generateDID({
      alsoKnownAs: [],
      services: [],
      method: 'web',
    });
    expect(result).toBeDefined();
    expect(result.verificationMethod).toBeDefined();
    expect(result.id.split(':')[1]).toEqual('web');
    expect(result.id).toContain('did:web:example.com:identity');
  });

  it('throw exception when web did base url is not set', () => {
    service.webDidPrefix = undefined;
    expect(() => service.getWebDidIdForId('abc'))
      .toThrow('Web did base url not found');
  });
});
