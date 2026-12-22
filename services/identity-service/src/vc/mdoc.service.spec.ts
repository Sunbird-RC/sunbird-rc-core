import * as crypto from 'crypto';
import { NotFoundException, InternalServerErrorException } from '@nestjs/common';
import { Document, MDoc } from '@auth0/mdl';
import * as x509 from '@peculiar/x509';
import { MdocService } from './mdoc.service';
import { DidService } from '../did/did.service';
import { PrismaService } from '../utils/prisma.service';
import { createInMemoryPrismaMock } from '../utils/test-infra.util';
import { createTestSigning } from '../keys/testing/test-signing.util';

describe('MdocService', () => {
  const signerDID = 'did:rcw:signer-1';
  const vmId = `${signerDID}#key-0`;
  const docType = 'org.iso.18013.5.1.mDL';

  let prisma: { identity: { findUnique: jest.Mock } };
  let t: ReturnType<typeof createTestSigning>;
  let service: MdocService;
  let didService: { resolveDID: jest.Mock };

  afterEach(() => { delete process.env.ENFORCE_KEY_AUTHORITY; });

  beforeEach(() => {
    prisma = { identity: { findUnique: jest.fn() } };
    t = createTestSigning(createInMemoryPrismaMock());
    // The DID registry resolves to the same document primeSigner() persists.
    didService = {
      resolveDID: jest.fn(async () => JSON.parse((await prisma.identity.findUnique()).didDoc)),
    };
    service = new MdocService(prisma as unknown as PrismaService, t.signing, t.registry, didService as unknown as DidService);
  });

  // The issuer's P-256 key lives in the (test) key provider; the DID document carries only its public half.
  async function primeSigner() {
    const publicKeyJwk = await t.signing.createKey({ keyId: vmId, did: signerDID, algorithm: 'P-256' });
    prisma.identity.findUnique.mockResolvedValue({
      id: signerDID,
      didDoc: JSON.stringify({
        id: signerDID,
        verificationMethod: [{ id: vmId, type: 'JsonWebKey2020', controller: signerDID, publicKeyJwk }],
        assertionMethod: [vmId],
      }),
    });
  }

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  describe('signMdoc', () => {
    it('signs an mdoc for a DID with a JsonWebKey2020 verification method', async () => {
      await primeSigner();
      const mdoc = await service.signMdoc(signerDID, docType, {
        'org.iso.18013.5.1': { given_name: 'Alice', family_name: 'Doe' },
      });
      expect(typeof mdoc).toBe('string');
      expect(mdoc.length).toBeGreaterThan(0);
    });

    it('accepts an optional deviceKeyJwk', async () => {
      await primeSigner();
      const { publicKey: deviceKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      const deviceKeyJwk = deviceKey.export({ format: 'jwk' });
      const mdoc = await service.signMdoc(
        signerDID,
        docType,
        { 'org.iso.18013.5.1': { given_name: 'Alice' } },
        deviceKeyJwk as any,
      );
      expect(typeof mdoc).toBe('string');
      expect(mdoc.length).toBeGreaterThan(0);
    });

    it('throws NotFoundException when the signer DID does not exist', async () => {
      prisma.identity.findUnique.mockResolvedValue(null);
      await expect(service.signMdoc(signerDID, docType, {})).rejects.toThrow(NotFoundException);
    });

    it('throws InternalServerErrorException when the Prisma read fails', async () => {
      prisma.identity.findUnique.mockRejectedValue(new Error('db down'));
      await expect(service.signMdoc(signerDID, docType, {})).rejects.toThrow(InternalServerErrorException);
    });

    it('throws NotFoundException when the DID has no JsonWebKey2020 verification method', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: signerDID,
        didDoc: JSON.stringify({
          id: signerDID,
          verificationMethod: [{ id: `${signerDID}#key-0`, type: 'Ed25519VerificationKey2020' }],
        }),
      });
      await expect(service.signMdoc(signerDID, docType, {})).rejects.toThrow(/JsonWebKey2020/);
    });

    it('throws NotFoundException when the P-256 key is not in the key registry (unmigrated DID)', async () => {
      prisma.identity.findUnique.mockResolvedValue({
        id: signerDID,
        didDoc: JSON.stringify({
          id: signerDID,
          verificationMethod: [{ id: vmId, type: 'JsonWebKey2020', publicKeyJwk: { kty: 'EC', crv: 'P-256' } }],
        }),
      });
      await expect(service.signMdoc(signerDID, docType, {})).rejects.toThrow(/JsonWebKey2020/);
    });

    it('signs the certificate and the COSE issuer signature with the provider-held key', async () => {
      await primeSigner();
      const purposes: string[] = [];
      const original = t.signing.sign.bind(t.signing);
      jest.spyOn(t.signing, 'sign').mockImplementation(async (keyId, data, purpose, ctx) => {
        purposes.push(purpose);
        return original(keyId, data, purpose, ctx);
      });
      const mdoc = await service.signMdoc(signerDID, docType, { 'org.iso.18013.5.1': { family_name: 'Doe' } });
      expect(purposes).toEqual(['x509', 'mdoc']);
      expect((await service.verifyMdoc(mdoc)).verified).toBe(true);
    });

    it('refuses callers from another authority', async () => {
      process.env.ENFORCE_KEY_AUTHORITY = 'true';
      const publicKeyJwk = await t.signing.createKey({ keyId: vmId, did: signerDID, algorithm: 'P-256', authority: 'moe' });
      prisma.identity.findUnique.mockResolvedValue({
        id: signerDID,
        didDoc: JSON.stringify({ id: signerDID, verificationMethod: [{ id: vmId, type: 'JsonWebKey2020', publicKeyJwk }] }),
      });
      await expect(service.signMdoc(signerDID, docType, { ns: { a: 1 } }, undefined, { authority: 'agri' }))
        .rejects.toThrow('not authorised');
    });
  });

  describe('verifyMdoc', () => {
    it('verifies a genuine signed mdoc round-trip', async () => {
      await primeSigner();
      const namespaces = { 'org.iso.18013.5.1': { given_name: 'Alice', family_name: 'Doe' } };
      const mdoc = await service.signMdoc(signerDID, docType, namespaces);

      const result = await service.verifyMdoc(mdoc);
      expect(result.verified).toBe(true);
      expect(result.docType).toBe(docType);
      expect(result.claims?.['org.iso.18013.5.1']).toMatchObject({ given_name: 'Alice', family_name: 'Doe' });
      expect(result.issuer).toBe(signerDID);
    });

    // An mdoc a stranger issued under their own self-signed certificate, naming `cn` as its subject.
    async function forgeMdoc(cn: string) {
      const webcrypto = (crypto as any).webcrypto;
      const alg = { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' };
      const keys = await webcrypto.subtle.generateKey(alg, true, ['sign', 'verify']);
      x509.cryptoProvider.set(webcrypto);
      const cert = await x509.X509CertificateGenerator.createSelfSigned({
        serialNumber: '01',
        name: `CN=${cn}, C=US`,
        notBefore: new Date(Date.now() - 864e5),
        notAfter: new Date(Date.now() + 365 * 864e5),
        signingAlgorithm: alg,
        keys,
      });
      const doc = await new Document(docType)
        .addIssuerNameSpace('org.iso.18013.5.1', { given_name: 'Mallory' })
        .useDigestAlgorithm('SHA-256')
        .addValidityInfo({})
        .sign({
          issuerPrivateKey: await webcrypto.subtle.exportKey('jwk', keys.privateKey),
          issuerCertificate: cert.toString('pem'),
          alg: 'ES256',
        });
      return Buffer.from(new MDoc([doc]).encode()).toString('base64url');
    }

    it('rejects an mdoc self-issued under a certificate that names no known DID', async () => {
      await primeSigner();
      didService.resolveDID.mockRejectedValue(new NotFoundException('nope'));
      const result = await service.verifyMdoc(await forgeMdoc('Totally Real DMV'));
      expect(result.verified).toBe(false);
      expect(result.error).toContain('could not be verified');
    });

    it("rejects an mdoc whose certificate names a real issuer DID but carries the attacker's key", async () => {
      await primeSigner();
      const result = await service.verifyMdoc(await forgeMdoc(signerDID));
      expect(result.verified).toBe(false);
      expect(result.error).toContain(`is not an active issuing key of DID '${signerDID}'`);
    });

    it('rejects an mdoc signed by a revoked key of the issuer DID', async () => {
      await primeSigner();
      const mdoc = await service.signMdoc(signerDID, docType, { 'org.iso.18013.5.1': { given_name: 'Alice' } });
      await t.registry.setStatus(vmId, 'REVOKED');
      const result = await service.verifyMdoc(mdoc);
      expect(result.verified).toBe(false);
      expect(result.error).toContain('is not an active issuing key');
    });

    it('rejects an mdoc signed by a key the DID does not list under assertionMethod', async () => {
      await primeSigner();
      const mdoc = await service.signMdoc(signerDID, docType, { 'org.iso.18013.5.1': { given_name: 'Alice' } });
      const doc = JSON.parse((await prisma.identity.findUnique()).didDoc);
      didService.resolveDID.mockResolvedValue({ ...doc, assertionMethod: [] });
      const result = await service.verifyMdoc(mdoc);
      expect(result.verified).toBe(false);
      expect(result.error).toContain('is not an active issuing key');
    });

    it('returns verified:false for garbage input', async () => {
      const result = await service.verifyMdoc('not-a-valid-mdoc');
      expect(result.verified).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('detects a tampered signature', async () => {
      await primeSigner();
      const mdoc = await service.signMdoc(signerDID, docType, {
        'org.iso.18013.5.1': { given_name: 'Alice' },
      });
      const bytes = Buffer.from(mdoc, 'base64url');
      const flipIndex = Math.floor(bytes.length / 2);
      bytes[flipIndex] = bytes[flipIndex] ^ 0xff;
      const tampered = bytes.toString('base64url');

      const result = await service.verifyMdoc(tampered);
      expect(result.verified).toBe(false);
    });
  });
});