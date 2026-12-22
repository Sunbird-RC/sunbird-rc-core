import { BadRequestException, NotFoundException, InternalServerErrorException } from '@nestjs/common';
import { importOnce } from '../utils/esm-import';
import VcService from './vc.service';
import { PrismaService } from '../utils/prisma.service';
import { DidService } from '../did/did.service';
import { VerificationKeyType } from '../did/dtos/GenerateDidRequest.dto';
import { createPrismaServiceOrMock } from '../utils/test-infra.util';
import { createTestSigning } from '../keys/testing/test-signing.util';
import * as jsigs from '@digitalcredentials/jsonld-signatures';

describe('VcService', () => {
  let service: VcService;
  let prisma: PrismaService;
  let t: ReturnType<typeof createTestSigning>;
  let didService: DidService;
  let didDoc: any;
  let ed2018Doc: any;
  let p256Doc: any;
  let multikeyDoc: any;

  const signPayload = {
    '@context': {
      name: 'http://schema.org/name',
    },
    name: 'Hello!',
  };

  beforeAll(async () => {
    prisma = await createPrismaServiceOrMock();
    t = createTestSigning(prisma);
    didService = new DidService(prisma, t.signing);
    didService.signingAlgorithm = 'Ed25519Signature2020';

    didDoc = await didService.generateDID({ alsoKnownAs: [], services: [], method: 'test' });
    ed2018Doc = await didService.generateDID({
      alsoKnownAs: [],
      services: [],
      method: 'test',
      keyPairType: VerificationKeyType.Ed25519VerificationKey2018,
    });
    p256Doc = await didService.generateDID({
      alsoKnownAs: [],
      services: [],
      method: 'test',
      keyPairType: VerificationKeyType.JsonWebKey2020,
    });
    multikeyDoc = await didService.generateDID({
      alsoKnownAs: [],
      services: [],
      method: 'test',
      keyPairType: VerificationKeyType.Multikey,
    });
  });

  beforeEach(async () => {
    service = new VcService(prisma, didService, t.signing, t.registry);
    await service.init();
  });

  afterEach(() => {
    delete process.env.ENFORCE_KEY_AUTHORITY;
    jest.restoreAllMocks();
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should sign a payload', async () => {
    const signedPayload = await service.sign(didDoc.id, signPayload);
    expect(signedPayload).toBeDefined();
    expect(signedPayload.proof).toBeDefined();
  });

  it('should verify a signed payload successfully', async () => {
    const signedPayload = await service.sign(didDoc.id, signPayload);
    const verified = await service.verify(didDoc.id, signedPayload);
    expect(verified).toBeDefined();
    expect(verified).toBeTruthy();
    expect(verified).toEqual(true);
  });

  it('signs through the KeyProvider and the proof names the signing key', async () => {
    const signSpy = jest.spyOn(t.provider, 'sign');
    const signed: any = await service.sign(didDoc.id, signPayload);
    expect(signSpy).toHaveBeenCalledTimes(1);
    expect(signed.proof.verificationMethod).toBe(`${didDoc.id}#key-0`);
    expect(await service.verify(didDoc.id, signed)).toBe(true);
  });

  it('a document JSON-LD cannot process (undefined term) is a 400, not a 500', async () => {
    const strict = { '@context': ['https://www.w3.org/ns/credentials/v2'], type: ['VerifiableCredential'], issuer: didDoc.id, undefinedTerm: 'x' };
    await expect(service.sign(didDoc.id, strict)).rejects.toThrow(BadRequestException);
  });

  it('a context that cannot be loaded is a 500, not a 400', async () => {
    const err = Object.assign(new Error('network down'), { name: 'jsonld.LoadDocumentError' });
    jest.spyOn(t.signing, 'sign').mockRejectedValueOnce(err);
    await expect(service.sign(didDoc.id, signPayload)).rejects.toThrow(InternalServerErrorException);
  });

  it.each([[undefined], [null], [''], [{ id: 'did:x', name: 'obj' }], [42]])('a signer DID of %p is a 400, not a database error', async (did) => {
    await expect(service.sign(did as any, signPayload)).rejects.toThrow(BadRequestException);
  });

  it('a signing failure that is not the document is still a 500', async () => {
    jest.spyOn(t.signing, 'sign').mockRejectedValueOnce(new Error('key provider down'));
    await expect(service.sign(didDoc.id, signPayload)).rejects.toThrow(InternalServerErrorException);
  });

  it('denies callers from another authority', async () => {
    process.env.ENFORCE_KEY_AUTHORITY = 'true';
    const owned = await didService.generateDID({ alsoKnownAs: [], services: [], method: 'test' }, { authority: 'moe' });
    await expect(service.sign(owned.id, signPayload, { authority: 'agri' })).rejects.toThrow('not authorised');
  });

  it('verifies with the key named in proof.verificationMethod, not just the first key', async () => {
    const signed: any = await service.sign(didDoc.id, signPayload);
    const doc = await didService.resolveDID(didDoc.id);
    doc.verificationMethod.unshift({ ...doc.verificationMethod[0], id: `${didDoc.id}#decoy`, publicKeyMultibase: 'z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK' });
    jest.spyOn(didService, 'resolveDID').mockResolvedValueOnce(doc);
    expect(await service.verify(didDoc.id, signed)).toBe(true);
  });

  it('should fail to verify a tampered payload', async () => {
    const signedPayload = await service.sign(didDoc.id, signPayload);
    signedPayload.name = 'Hello changed';
    const verified = await service.verify(didDoc.id, signedPayload);
    expect(verified).toBeDefined();
    expect(verified).toBeFalsy();
    expect(verified).toEqual(false);
  });

  describe('additional signature suites', () => {
    it('keeps the v2.1 Ed25519Signature2020 proof for an Ed25519VerificationKey2020 DID, signed through the KeyProvider', async () => {
      const signSpy = jest.spyOn(t.provider, 'sign');
      const signed: any = await service.sign(didDoc.id, signPayload);
      expect(signSpy).toHaveBeenCalledTimes(1);
      expect(signSpy.mock.calls[0][1]).toBe('Ed25519');
      expect(signed.proof).toMatchObject({
        type: 'Ed25519Signature2020',
        verificationMethod: `${didDoc.id}#key-0`,
        proofPurpose: 'assertionMethod',
      });
      expect(await service.verify(didDoc.id, signed)).toBe(true);
      signed.name = 'Hello changed';
      expect(await service.verify(didDoc.id, signed)).toBe(false);
    });

    it('signs a Multikey DID with DataIntegrityProof / eddsa-rdfc-2022 through the KeyProvider', async () => {
      const signSpy = jest.spyOn(t.provider, 'sign');
      const signed: any = await service.sign(multikeyDoc.id, signPayload);
      expect(signSpy).toHaveBeenCalledTimes(1);
      expect(signSpy.mock.calls[0][1]).toBe('Ed25519');
      expect(signed.proof).toMatchObject({
        type: 'DataIntegrityProof',
        cryptosuite: 'eddsa-rdfc-2022',
        verificationMethod: `${multikeyDoc.id}#key-0`,
        proofPurpose: 'assertionMethod',
      });
      expect(signed['@context']).toContain('https://w3id.org/security/data-integrity/v2');
    });

    it('signs and verifies a Multikey DID with eddsa-rdfc-2022', async () => {
      expect(multikeyDoc.verificationMethod[0].type).toBe('Multikey');
      const signed: any = await service.sign(multikeyDoc.id, signPayload);
      expect(signed.proof).toMatchObject({ type: 'DataIntegrityProof', cryptosuite: 'eddsa-rdfc-2022' });
      expect(await service.verify(multikeyDoc.id, signed)).toBe(true);
      signed.name = 'Hello changed';
      expect(await service.verify(multikeyDoc.id, signed)).toBe(false);
    });

    it('still verifies an Ed25519Signature2020 proof issued before this release', async () => {
      const { Ed25519VerificationKey2020 } = await importOnce('@digitalbazaar/ed25519-verification-key-2020');
      const { Ed25519Signature2020 } = await importOnce('@digitalbazaar/ed25519-signature-2020');
      const did = `did:test:legacy-${Date.now()}`;
      const key = await Ed25519VerificationKey2020.generate({ id: `${did}#key-0`, controller: did });
      const vm = { '@context': 'https://w3id.org/security/suites/ed25519-2020/v1', ...key.export({ publicKey: true }) };
      const doc = { '@context': ['https://www.w3.org/ns/did/v1'], id: did, verificationMethod: [vm], assertionMethod: [vm.id] };
      await prisma.identity.create({ data: { id: did, didDoc: JSON.stringify(doc) } });
      const legacy: any = await jsigs.sign({ ...signPayload }, {
        suite: new Ed25519Signature2020({ key }),
        purpose: new jsigs.purposes.AssertionProofPurpose(),
        documentLoader: service.getDocumentLoader(doc),
        addSuiteContext: true,
      });
      expect(legacy.proof.type).toBe('Ed25519Signature2020');
      expect(await service.verify(did, legacy)).toBe(true);
      legacy.name = 'Hello changed';
      expect(await service.verify(did, legacy)).toBe(false);
    });

    it('signs a P-256 DID with DataIntegrityProof / ecdsa-rdfc-2019 through the KeyProvider', async () => {
      const signSpy = jest.spyOn(t.provider, 'sign');
      const signed: any = await service.sign(p256Doc.id, signPayload);
      expect(signSpy).toHaveBeenCalledTimes(1);
      expect(signSpy.mock.calls[0][1]).toBe('P-256');
      expect(signed.proof).toMatchObject({
        type: 'DataIntegrityProof',
        cryptosuite: 'ecdsa-rdfc-2019',
        verificationMethod: `${p256Doc.id}#key-0`,
        proofPurpose: 'assertionMethod',
      });
      expect(signed['@context']).toContain('https://w3id.org/security/data-integrity/v2');
    });

    it('verifies an ecdsa-rdfc-2019 proof and rejects a tampered one', async () => {
      const signed: any = await service.sign(p256Doc.id, signPayload);
      expect(await service.verify(p256Doc.id, signed)).toBe(true);
      signed.name = 'Hello changed';
      expect(await service.verify(p256Doc.id, signed)).toBe(false);
    });

    it('rejects a Data Integrity proof whose key is not one of the signer DID\'s keys', async () => {
      const signed: any = await service.sign(multikeyDoc.id, signPayload);
      const getSuite = jest.spyOn(service, 'getSuite');
      expect(await service.verify(p256Doc.id, signed)).toBe(false);
      expect(getSuite).not.toHaveBeenCalled();
    });

    it('refuses JSON-LD signing for a DID with no signing key', async () => {
      const keyless = await didService.generateDID({ alsoKnownAs: [], services: [], method: 'test', withKey: false });
      await expect(service.sign(keyless.id, signPayload)).rejects.toThrow(BadRequestException);
    });

    it('keeps the v2.1 Ed25519Signature2018 proof for an Ed25519VerificationKey2018 DID', async () => {
      const signed: any = await service.sign(ed2018Doc.id, signPayload);
      expect(signed.proof).toMatchObject({ type: 'Ed25519Signature2018', verificationMethod: `${ed2018Doc.id}#key-0` });
      expect(await service.verify(ed2018Doc.id, signed)).toBe(true);
      signed.name = 'Hello changed';
      expect(await service.verify(ed2018Doc.id, signed)).toBe(false);
    });
  });

  describe('getSuite', () => {
    it('throws NotFoundException for an unsupported signature type', async () => {
      await expect(
        service.getSuite({ type: 'Ed25519VerificationKey2020' }, 'NoSuchSignature2099'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the verification method type is not supported by the signature type', async () => {
      await expect(
        service.getSuite({ type: 'RsaVerificationKey2018' }, 'Ed25519Signature2020'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException for an unknown Data Integrity cryptosuite', async () => {
      await expect(
        service.getSuite({ type: 'Ed25519VerificationKey2020' }, 'DataIntegrityProof', 'bbs-2023'),
      ).rejects.toThrow("Cryptosuite 'bbs-2023' not supported");
    });
  });

  describe('error paths', () => {
    it('throws InternalServerErrorException when the Prisma read fails during sign', async () => {
      jest.spyOn(prisma.identity, 'findUnique').mockRejectedValueOnce(new Error('db down'));
      await expect(service.sign(didDoc.id, signPayload)).rejects.toThrow(InternalServerErrorException);
    });

    it('throws BadRequestException when the signer DID was created without a key', async () => {
      const keyless = await didService.generateDID({ alsoKnownAs: [], services: [], method: 'test', withKey: false });
      await expect(service.sign(keyless.id, signPayload)).rejects.toThrow('has no signing key');
    });

    it('throws InternalServerErrorException when the stored DID document is corrupt', async () => {
      jest.spyOn(prisma.identity, 'findUnique').mockResolvedValueOnce({ id: 'did:test:corrupt', didDoc: '{not json' } as any);
      await expect(service.sign('did:test:corrupt', signPayload)).rejects.toThrow('Error signing the document');
    });

    it('throws NotFoundException when the signer DID does not exist', async () => {
      await expect(service.sign('did:does-not-exist', signPayload)).rejects.toThrow(NotFoundException);
    });

    it('throws InternalServerErrorException when resolving the signer DID fails during verify', async () => {
      jest.spyOn(didService, 'resolveDID').mockRejectedValueOnce(new Error('resolve failed'));
      await expect(service.verify(didDoc.id, {})).rejects.toThrow(InternalServerErrorException);
    });
  });
});