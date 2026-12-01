import * as crypto from 'crypto';
import * as jsigs from '@digitalcredentials/jsonld-signatures';
import VcService from './vc.service';
import { DidService } from '../did/did.service';
import { PrismaService } from '../utils/prisma.service';
import { createPrismaServiceOrMock } from '../utils/test-infra.util';
import { createTestSigning } from '../keys/testing/test-signing.util';
import { base58Decode } from '../keys/encoding';
import { DOCUMENTS } from './documents';
import * as fs from 'fs';
import * as path from 'path';

// JSON, not a .ts module, so the vectors' published test keys stay out of the build and the private-key guard.
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'testing', 'w3c-test-vectors.json'), 'utf8'));
const {
  eddsaKeyPair: EDDSA_KEY_PAIR, eddsaRdfc2022Signed: EDDSA_RDFC_2022_SIGNED, ecdsaP256KeyPair: ECDSA_P256_KEY_PAIR,
  ecdsaRdfc2019P256Signed: ECDSA_RDFC_2019_P256_SIGNED, examplesV2Context: EXAMPLES_V2_CONTEXT,
  examplesV2ContextUrl: EXAMPLES_V2_CONTEXT_URL, unsigned: UNSIGNED_CREDENTIAL,
} = V;

// Conformance against the W3C specification test vectors (vc-di-eddsa, vc-di-ecdsa).
describe('W3C Data Integrity test vectors', () => {
  let prisma: PrismaService;
  let service: VcService;

  // The vectors' issuer key as a did:key DID document with a Multikey verification method.
  const didKeyDocument = (publicKeyMultibase: string) => {
    const did = `did:key:${publicKeyMultibase}`;
    const vmId = `${did}#${publicKeyMultibase}`;
    return {
      '@context': ['https://www.w3.org/ns/did/v1'],
      id: did,
      verificationMethod: [{
        '@context': 'https://w3id.org/security/multikey/v1', id: vmId, type: 'Multikey', controller: did, publicKeyMultibase,
      }],
      assertionMethod: [vmId],
    };
  };
  const eddsaDoc = didKeyDocument(EDDSA_KEY_PAIR.publicKeyMultibase);
  const ecdsaDoc = didKeyDocument(ECDSA_P256_KEY_PAIR.publicKeyMultibase);

  beforeAll(async () => {
    DOCUMENTS[EXAMPLES_V2_CONTEXT_URL] = EXAMPLES_V2_CONTEXT;
    prisma = await createPrismaServiceOrMock();
    const t = createTestSigning(prisma);
    for (const doc of [eddsaDoc, ecdsaDoc]) {
      await prisma.identity.create({ data: { id: doc.id, didDoc: JSON.stringify(doc) } });
    }
    service = new VcService(prisma, new DidService(prisma, t.signing, t.registry), t.signing, t.registry);
    await service.init();
  });

  afterAll(() => {
    delete DOCUMENTS[EXAMPLES_V2_CONTEXT_URL];
  });

  it('verifies the eddsa-rdfc-2022 vector and rejects it once tampered', async () => {
    expect(await service.verify(eddsaDoc.id, structuredClone(EDDSA_RDFC_2022_SIGNED))).toBe(true);
    const tampered: any = structuredClone(EDDSA_RDFC_2022_SIGNED);
    tampered.credentialSubject.alumniOf = 'Another School';
    expect(await service.verify(eddsaDoc.id, tampered)).toBe(false);
  });

  it('verifies the ecdsa-rdfc-2019 (P-256) vector and rejects it once tampered', async () => {
    expect(await service.verify(ecdsaDoc.id, structuredClone(ECDSA_RDFC_2019_P256_SIGNED))).toBe(true);
    const tampered: any = structuredClone(ECDSA_RDFC_2019_P256_SIGNED);
    tampered.credentialSubject.alumniOf = 'Another School';
    expect(await service.verify(ecdsaDoc.id, tampered)).toBe(false);
  });

  it('reproduces the eddsa-rdfc-2022 vector proof exactly (Ed25519 signatures are deterministic)', async () => {
    // privateKeyMultibase = 'z' + base58(0x80 0x26 || 32-byte seed); wrap the seed as PKCS#8 for Node.
    const seed = base58Decode(EDDSA_KEY_PAIR.privateKeyMultibase.slice(1)).slice(2);
    const privateKey = crypto.createPrivateKey({
      key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(seed)]),
      format: 'der', type: 'pkcs8',
    });
    // Same signer contract identity-service uses with a key provider: raw Ed25519 signature over the suite's bytes.
    const signer = {
      id: eddsaDoc.verificationMethod[0].id,
      algorithm: 'Ed25519',
      sign: async ({ data }: { data: Uint8Array }) => new Uint8Array(crypto.sign(null, Buffer.from(data), privateKey)),
    };
    const signed: any = await jsigs.sign(structuredClone(UNSIGNED_CREDENTIAL), {
      suite: new service.map.DataIntegrityProof({ signer, cryptosuite: service.map.eddsaRdfc2022, date: EDDSA_RDFC_2022_SIGNED.proof.created }),
      purpose: new jsigs.purposes.AssertionProofPurpose(),
      documentLoader: service.getDocumentLoader(eddsaDoc),
      addSuiteContext: true,
      compactProof: false,
    });
    expect(signed).toEqual(EDDSA_RDFC_2022_SIGNED);
  });
});
