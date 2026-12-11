import { Test, TestingModule } from '@nestjs/testing';
import { CredentialsService } from './credentials.service';
import Ajv2019 from 'ajv/dist/2019';
import { UnsignedVCValidator, VCValidator } from './types/validators';
import { SchemaUtilsSerivce } from './utils/schema.utils.service';
import { IdentityUtilsService } from './utils/identity.utils.service';
import { RenderingUtilsService } from './utils/rendering.utils.service';
import { CredentialFormatService } from './utils/credential-format.service';
import { StatusListService } from './utils/status-list.service';
import { RevocationListImpl } from '../revocation-list/revocation-list.impl';
import { PrismaClient } from '@prisma/client';
import {
  generateCredentialRequestPayload,
  generateV2CredentialRequestPayload,
  generateCredentialSchemaTestBody,
  getCredentialByIdSchema,
  issueCredentialReturnTypeSchema,
  generateRenderingTemplatePayload,
} from './credentials.fixtures';
import { RENDER_OUTPUT } from './enums/renderOutput.enum';
import { TerminusModule } from '@nestjs/terminus';
import { HttpModule, HttpService } from '@nestjs/axios';
import { execSync } from 'child_process';
import { InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { DOCUMENTS } from './documents';
import * as crypto from 'crypto';

const hasWkhtmltopdf = (() => {
  try {
    execSync('which wkhtmltopdf', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

// setup ajv
const ajv = new Ajv2019({ strictTuples: false });
ajv.addFormat('date-time', function isValidDateTime(dateTimeString) {
    // Regular expression for ISO 8601 date-time format
    const iso8601Regex = /^(\d{4}-[01]\d-[0-3]\d[T\s](?:[0-2]\d:[0-5]\d:[0-5]\d(?:\.\d+)?|23:59:60)(?:Z|[+-][0-2]\d:[0-5]\d)?)$/;

    // Check if the string matches the ISO 8601 format
    if (!iso8601Regex.test(dateTimeString)) {
      return false;
    }

    // Check if the string can be parsed into a valid date
    const date = new Date(dateTimeString);
    return !isNaN(date.getTime());
  }
);

describe('CredentialsService', () => {
  let service: CredentialsService;
  let httpSerivce: HttpService;
  let identityUtilsService: IdentityUtilsService;

  const validate = ajv.compile(issueCredentialReturnTypeSchema);
  const getCredReqValidate = ajv.compile(getCredentialByIdSchema);

  let issuerDID;
  let subjectDID;
  let credentialSchemaID;
  let sampleCredReqPayload;

  beforeAll(async () => {
    const module: TestingModule = await Test.createTestingModule({
      imports: [TerminusModule, HttpModule],
      providers: [
        CredentialsService,
        PrismaClient,
        RenderingUtilsService,
        SchemaUtilsSerivce,
        IdentityUtilsService,
        CredentialFormatService,
        StatusListService,
        RevocationListImpl,
      ],
    }).compile();

    service = module.get<CredentialsService>(CredentialsService);
    httpSerivce = module.get<HttpService>(HttpService);
    identityUtilsService =
      module.get<IdentityUtilsService>(IdentityUtilsService);

    issuerDID = await identityUtilsService.generateDID([
      'VerifiableCredentialTESTINGIssuer',
    ]);
    issuerDID = issuerDID[0].id;

    subjectDID = await identityUtilsService.generateDID([
      'VerifiableCredentialTESTINGIssuer',
    ]);
    subjectDID = subjectDID[0].id;

    const schemaPayload = generateCredentialSchemaTestBody();
    schemaPayload.schema.author = issuerDID;
    const schema = await httpSerivce.axiosRef.post(
      `${process.env.SCHEMA_BASE_URL}/credential-schema`,
      schemaPayload
    );
    credentialSchemaID = schema.data.schema.id;
    sampleCredReqPayload = generateCredentialRequestPayload(
      issuerDID,
      subjectDID,
      credentialSchemaID,
      schema.data.schema.version
    );
  });

  beforeEach(async () => {
    jest.restoreAllMocks();
  })

  it('service should be defined', () => {
    expect(service).toBeDefined();
  });

  it('should issue a credential', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    VCValidator.parse(newCred.credential);
    expect(validate(newCred)).toBe(true);
  });

  it('should issue a VC 2.0 credential (validFrom/validUntil, v2 context)', async () => {
    const v2Payload = generateV2CredentialRequestPayload(
      issuerDID,
      subjectDID,
      credentialSchemaID,
      sampleCredReqPayload.credentialSchemaVersion
    );
    const newCred = await service.issueCredential(v2Payload);
    UnsignedVCValidator.parse(newCred.credential);
    expect(newCred.credential['@context']).toContain(
      'https://www.w3.org/ns/credentials/v2'
    );
    expect(newCred.credential['validFrom']).toBeDefined();
    expect(newCred.credential['issuanceDate']).toBeUndefined();
  });

  it('should verify both a 1.1 and a 2.0 credential in the same run', async () => {
    const v1Cred = await service.issueCredential(sampleCredReqPayload);
    const v2Payload = generateV2CredentialRequestPayload(
      issuerDID,
      subjectDID,
      credentialSchemaID,
      sampleCredReqPayload.credentialSchemaVersion
    );
    const v2Cred = await service.issueCredential(v2Payload);

    const v1Result: any = await service.verifyCredential(v1Cred.credential as any);
    const v2Result: any = await service.verifyCredential(v2Cred.credential as any);

    expect(v1Result.checks?.[0]?.proof).toBe('OK');
    expect(v2Result.checks?.[0]?.proof).toBe('OK');
  });

  describe("getCredentialById", () => {
    let newCred: any;
    beforeAll(async () => {
      newCred = await service.issueCredential(sampleCredReqPayload);
    })

    it('should get a credential in JSON', async () => {
      const cred = await service.getCredentialById(newCred.credential?.id);
      UnsignedVCValidator.parse(cred);
      expect(getCredReqValidate(cred)).toBe(true);
    });

    it('should get a credential in QR', async () => {
      const dataURL = await service.getCredentialById(newCred.credential?.id, null, null, RENDER_OUTPUT.QR);
      expect(dataURL).toBeDefined(); // Assert that the dataURL is defined
      expect(dataURL).toContain('data:image/png;base64,');
    });

    it('should get a credential in HTML', async () => {
      const templatePayload = generateRenderingTemplatePayload(newCred.credentialSchemaId, "1.0.0")
      const template = await httpSerivce.axiosRef.post(`${process.env.SCHEMA_BASE_URL}/template`, templatePayload);
      const cred = await service.getCredentialById(newCred.credential?.id, template.data.template.templateId, null, RENDER_OUTPUT.HTML);
      expect(cred).toContain('</html>')
      expect(cred).toContain('IIIT Sonepat, NIT Kurukshetra')
      expect(cred).toBeDefined()
    });

    const itPdf = hasWkhtmltopdf ? it : it.skip;
    itPdf('should get a credential in PDF', async () => {
      const templatePayload = generateRenderingTemplatePayload(newCred.credentialSchemaId, "1.0.0")
      const template = await httpSerivce.axiosRef.post(`${process.env.SCHEMA_BASE_URL}/template`, templatePayload);
      const cred: any = await service.getCredentialById(newCred.credential?.id, template.data.template.templateId, null, RENDER_OUTPUT.PDF);
      expect(cred).toBeDefined()
      // wkhtmltopdf renders asynchronously and returns a stream. Read it to the end so a render
      // failure fails this test, instead of surfacing as an unhandled error in a later one.
      const chunks: Buffer[] = [];
      await new Promise<void>((resolve, reject) => {
        cred.on('data', (c: Buffer) => chunks.push(c)).on('end', resolve).on('error', reject);
      });
      expect(Buffer.concat(chunks).subarray(0, 4).toString()).toBe('%PDF');
    }, 30000);

    it('should get a credential in STRING', async () => {
      const cred = await service.getCredentialById(newCred.credential?.id, null, null, RENDER_OUTPUT.STRING);
      expect(cred).toBeDefined()
    });

    it('should throw because no credential is present to be searched by ID', async () => {
      await expect(service.getCredentialById('did:ulp:123')).rejects.toThrow();
    });
  })

  it('should throw because credential not present to be verified', async () => {
    await expect(service.verifyCredentialById('did:ulp:123')).rejects.toThrow();
  });

  it('should verify an issued credential (expired)', async () => {
    const expiredPayload = JSON.parse(JSON.stringify(sampleCredReqPayload));
    expiredPayload.credential.issuanceDate = '2023-02-06T11:56:27.259Z';
    expiredPayload.credential.expirationDate = '2023-02-08T11:56:27.259Z';

    const newCred = await service.issueCredential(expiredPayload);
    const verifyRes: any = await service.verifyCredentialById((newCred.credential as any)['id']);
    expect(verifyRes.status).toEqual("ISSUED");
    expect(verifyRes.checks[0].expired).toEqual("NOK");
    expect(verifyRes.checks[0].proof).toEqual("NOK");
    expect(verifyRes.checks[0].revoked).toEqual("OK");
  });

  it('should return an empty revocation list', async () => {
    const res = await service.getRevocationList('did:nonexistent:empty-test');
    expect(res).toEqual([]);
  });

  it('should say revoked', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    expect(
      await service.deleteCredential((newCred.credential as any).id)
    ).toHaveProperty('status', 'REVOKED');
  });

  it('should throw while delete because credential not present', async () => {
    await expect(service.deleteCredential('did:ulp:123')).rejects.toThrow();
  });

  it('should throw', async () => {
    await expect(
      service.getCredentialsBySubjectOrIssuer({
        subject: { id: 'did:ulp:123' },
      })
    ).rejects.toThrow();
  });

  it('should return array of creds based on issuer', async () => {
      const newCred = await service.issueCredential(sampleCredReqPayload);
      expect(
        await service.getCredentialsBySubjectOrIssuer({
          issuer: {
            id: (newCred.credential as any)?.issuer,
          },
        })
      ).toBeInstanceOf(Array);
  });


  it('should return array of creds based on issuer', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    expect(
      await service.getCredentials(['tag1'])
    ).toBeInstanceOf(Array);
      const res = await service.getCredentials(['tag1'], 2, 1000)
      expect(res.length).toEqual(0)
  });



  it('should give revockedList by issuerId', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    expect((newCred.credential as any).id).toBeDefined();
    const revockedCred  = await service.deleteCredential((newCred.credential as any).id)
    expect(
      await service.getRevocationList(
       (revockedCred as any)?.issuer,
      )
    ).toBeInstanceOf(Array);
  });

  it('should give revockedList of all creds', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    expect((newCred.credential as any).id).toBeDefined();
    const revockedCred  = await service.deleteCredential((newCred.credential as any).id)
    expect(
      await service.getRevocationList(undefined)
    ).toBeInstanceOf(Array);
  });


  it('should throw error by saying enter a valid issuer Id', async () => {
    const newCred = await service.issueCredential(sampleCredReqPayload);
    expect((newCred.credential as any).id).toBeDefined();
    const revockedCred  = await service.deleteCredential((newCred.credential as any).id)
    await expect(
      service.getRevocationList("")
    ).rejects.toThrow();
  });

});

// Mocked-unit coverage for branches the real-DB/real-HTTP suite above can't
// reliably reach (error paths, format dispatch, presentation holder-binding).
// Every dependency is mocked here — no DB, no identity-service/credential-schema HTTP.
describe('CredentialsService — mocked unit branches', () => {
  const makeService = async (overrides: any = {}) => {
    const service = new CredentialsService(
      (overrides.prisma || {}) as any,
      (overrides.identityUtilsService || {}) as any,
      (overrides.renderingUtilsService || {}) as any,
      (overrides.schemaUtilsService || {}) as any,
      (overrides.credentialFormatService || {}) as any,
      (overrides.statusListService || {}) as any,
    );
    await service.init();
    return service;
  };

  describe('getSuite', () => {
    it('throws NotFoundException for an unsupported signature type', async () => {
      const service = await makeService();
      await expect(
        service.getSuite({ type: 'Ed25519VerificationKey2020' } as any, 'NoSuchSignature2099'),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws NotFoundException when the verification method type is not supported by the signature type', async () => {
      const service = await makeService();
      await expect(
        service.getSuite({ type: 'RsaVerificationKey2018' } as any, 'Ed25519Signature2020'),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('verifyCredential — ecdsa-rdfc-2019 (P-256 DataIntegrityProof)', () => {
    const issuer = 'did:rcw:p256-issuer';
    const vmId = `${issuer}#key-0`;

    // Signs the way identity-service does for a P-256 key: ECDSA over SHA-256, 64-byte r||s.
    const signP256 = async () => {
      const { DataIntegrityProof } = await import('@digitalbazaar/data-integrity');
      const { cryptosuite } = await import('@digitalbazaar/ecdsa-rdfc-2019-cryptosuite');
      const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const didDoc = {
        '@context': ['https://www.w3.org/ns/did/v1'],
        id: issuer,
        verificationMethod: [{ id: vmId, type: 'JsonWebKey2020', controller: issuer, publicKeyJwk: publicKey.export({ format: 'jwk' }) }],
        assertionMethod: [vmId],
      };
      const signer = {
        id: vmId,
        algorithm: 'P-256',
        sign: async ({ data }) => new Uint8Array(crypto.sign('sha256', data, { key: privateKey, dsaEncoding: 'ieee-p1363' })),
      };
      const service = await makeService();
      const credential = await service.map.vc.issue({
        credential: {
          '@context': ['https://www.w3.org/2018/credentials/v1', { grade: 'https://schema.org/grade' }],
          type: ['VerifiableCredential'],
          issuer,
          issuanceDate: '2026-01-01T00:00:00Z',
          expirationDate: '2099-01-01T00:00:00Z',
          credentialSubject: { id: 'did:rcw:holder-1', grade: 'A' },
        },
        suite: new DataIntegrityProof({ signer, cryptosuite }),
        documentLoader: service.getDocumentLoader(didDoc as any),
      });
      return { didDoc, credential };
    };

    it('verifies a P-256 credential and rejects a tampered one', async () => {
      const { didDoc, credential } = await signP256();
      expect(credential.proof).toMatchObject({ type: 'DataIntegrityProof', cryptosuite: 'ecdsa-rdfc-2019' });
      const service = await makeService({ identityUtilsService: { resolveDID: jest.fn().mockResolvedValue(didDoc) } });

      const ok: any = await service.verifyCredential(structuredClone(credential));
      expect(ok.checks[0].proof).toBe('OK');

      const tampered = structuredClone(credential);
      tampered.credentialSubject.grade = 'B';
      const bad: any = await service.verifyCredential(tampered);
      expect(bad.checks[0].proof).toBe('NOK');
    });

    it('serves verification-method URLs from the DID document', async () => {
      const { didDoc } = await signP256();
      const service = await makeService();
      const result = await service.getDocumentLoader(didDoc as any)(vmId);
      expect(result.document).toMatchObject({ id: vmId, type: 'JsonWebKey2020' });
    });
  });

  describe('verifyCredential — eddsa-rdfc-2022 (Ed25519 DataIntegrityProof)', () => {
    const issuer = 'did:rcw:ed25519-issuer';
    const vmId = `${issuer}#key-0`;

    // A VC 2.0 credential signed the way identity-service does for an Ed25519 key (Ed25519VerificationKey2020 on the DID).
    const signEd25519 = async () => {
      const { DataIntegrityProof } = await import('@digitalbazaar/data-integrity');
      const { cryptosuite } = await import('@digitalbazaar/eddsa-rdfc-2022-cryptosuite');
      const { Ed25519VerificationKey2020 } = await import('@digitalbazaar/ed25519-verification-key-2020');
      const key = await Ed25519VerificationKey2020.generate({ id: vmId, controller: issuer });
      const didDoc = {
        '@context': ['https://www.w3.org/ns/did/v1'],
        id: issuer,
        verificationMethod: [{ '@context': 'https://w3id.org/security/suites/ed25519-2020/v1', ...key.export({ publicKey: true }) }],
        assertionMethod: [vmId],
      };
      const service = await makeService();
      const credential = await service.map.vc.issue({
        credential: {
          '@context': ['https://www.w3.org/ns/credentials/v2', { grade: 'https://schema.org/grade' }],
          type: ['VerifiableCredential'],
          issuer,
          validFrom: '2026-01-01T00:00:00Z',
          validUntil: '2099-01-01T00:00:00Z',
          credentialSubject: { id: 'did:rcw:holder-1', grade: 'A' },
        },
        suite: new DataIntegrityProof({ signer: { ...key.signer(), algorithm: 'Ed25519' }, cryptosuite }),
        documentLoader: service.getDocumentLoader(didDoc as any),
      });
      return { didDoc, credential };
    };

    it('verifies an Ed25519 VC 2.0 credential and rejects a tampered one', async () => {
      const { didDoc, credential } = await signEd25519();
      expect(credential.proof).toMatchObject({ type: 'DataIntegrityProof', cryptosuite: 'eddsa-rdfc-2022' });
      const service = await makeService({ identityUtilsService: { resolveDID: jest.fn().mockResolvedValue(didDoc) } });

      const ok: any = await service.verifyCredential(structuredClone(credential));
      expect(ok.checks[0].proof).toBe('OK');

      const tampered = structuredClone(credential);
      tampered.credentialSubject.grade = 'B';
      const bad: any = await service.verifyCredential(tampered);
      expect(bad.checks[0].proof).toBe('NOK');
    });

    it('verifies an Ed25519 credential whose issuer publishes a Multikey', async () => {
      const { DataIntegrityProof } = await import('@digitalbazaar/data-integrity');
      const { cryptosuite } = await import('@digitalbazaar/eddsa-rdfc-2022-cryptosuite');
      const Ed25519Multikey = await import('@digitalbazaar/ed25519-multikey');
      const key = await Ed25519Multikey.generate({ id: vmId, controller: issuer });
      const vm = await key.export({ publicKey: true, includeContext: true });
      expect(vm.type).toBe('Multikey');
      const didDoc = { '@context': ['https://www.w3.org/ns/did/v1'], id: issuer, verificationMethod: [vm], assertionMethod: [vmId] };
      const signer = await makeService();
      const credential = await signer.map.vc.issue({
        credential: {
          '@context': ['https://www.w3.org/ns/credentials/v2', { grade: 'https://schema.org/grade' }],
          type: ['VerifiableCredential'],
          issuer,
          validFrom: '2026-01-01T00:00:00Z',
          credentialSubject: { id: 'did:rcw:holder-1', grade: 'A' },
        },
        suite: new DataIntegrityProof({ signer: key.signer(), cryptosuite }),
        documentLoader: signer.getDocumentLoader(didDoc as any),
      });
      const service = await makeService({ identityUtilsService: { resolveDID: jest.fn().mockResolvedValue(didDoc) } });
      const ok: any = await service.verifyCredential(structuredClone(credential));
      expect(ok.checks[0].proof).toBe('OK');
    });

    it('rejects an unknown Data Integrity cryptosuite', async () => {
      const service = await makeService();
      await expect(
        service.getSuite({ type: 'Ed25519VerificationKey2020' } as any, 'DataIntegrityProof', 'bbs-2023'),
      ).rejects.toThrow("Cryptosuite 'bbs-2023' not supported");
    });
  });

  describe('getDocumentLoader', () => {
    it('resolves the DID document itself for a self-reference URL', async () => {
      const service = await makeService();
      const didDoc = { id: 'did:rcw:issuer-1' };
      const loader = service.getDocumentLoader(didDoc as any);
      const result = await loader('did:rcw:issuer-1');
      expect(result.document).toBe(didDoc);
    });

    it('resolves a known static document from the DOCUMENTS map', async () => {
      const service = await makeService();
      const loader = service.getDocumentLoader({ id: 'did:x' } as any);
      const knownUrl = Object.keys(DOCUMENTS)[0];
      const result = await loader(knownUrl);
      expect(result.document).toBe((DOCUMENTS as any)[knownUrl]);
    });
  });

  describe('checkChallengeDomain', () => {
    it('returns checked:false, ok:true when no options are supplied', async () => {
      const service = await makeService();
      const result = (service as any).checkChallengeDomain({ challenge: 'x' }, undefined);
      expect(result).toEqual({ checked: false, ok: true });
    });

    it('passes when challenge and domain both match', async () => {
      const service = await makeService();
      const result = (service as any).checkChallengeDomain(
        { challenge: 'c1', domain: 'd1' },
        { challenge: 'c1', domain: 'd1' },
      );
      expect(result).toEqual({ checked: true, ok: true });
    });

    it('fails when the challenge mismatches', async () => {
      const service = await makeService();
      const result = (service as any).checkChallengeDomain(
        { challenge: 'wrong' },
        { challenge: 'c1' },
      );
      expect(result).toEqual({ checked: true, ok: false });
    });

    it('fails when the domain mismatches', async () => {
      const service = await makeService();
      const result = (service as any).checkChallengeDomain(
        { domain: 'wrong' },
        { domain: 'd1' },
      );
      expect(result).toEqual({ checked: true, ok: false });
    });
  });

  describe('verifyCredential — enveloped formats (verifyEnvelopedCredential)', () => {
    it('verifies a JWT-enveloped credential (two dots, no ~)', async () => {
      const verifyJwt = jest.fn().mockResolvedValue({
        verified: true,
        payload: { vc: { expirationDate: new Date(Date.now() + 100000).toISOString() } },
      });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('header.payload.signature');
      expect(verifyJwt).toHaveBeenCalledWith('header.payload.signature');
      expect(result.checks[0].proof).toBe('OK');
    });

    it('verifies an SD-JWT-enveloped credential (contains ~)', async () => {
      const verifySdJwt = jest.fn().mockResolvedValue({ verified: true, claims: {} });
      const service = await makeService({ identityUtilsService: { verifySdJwt } });
      const result: any = await service.verifyCredential('sd.jwt.value~disclosure');
      expect(verifySdJwt).toHaveBeenCalled();
      expect(result.checks[0].proof).toBe('OK');
    });

    it('verifies an mdoc-enveloped credential (no dots, no ~)', async () => {
      const verifyMdoc = jest.fn().mockResolvedValue({ verified: true, claims: {}, docType: 'org.iso.18013.5.1' });
      const service = await makeService({ identityUtilsService: { verifyMdoc } });
      const result: any = await service.verifyCredential('mdoc_base64_no_separators');
      expect(verifyMdoc).toHaveBeenCalled();
      expect(result.docType).toBe('org.iso.18013.5.1');
      expect(result.checks[0].proof).toBe('OK');
    });

    it('reports proof NOK when the JWT signature does not verify', async () => {
      const verifyJwt = jest.fn().mockResolvedValue({ verified: false });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      expect(result.checks[0].proof).toBe('NOK');
    });

    it('returns errors when the identity-service call rejects', async () => {
      const verifyJwt = jest.fn().mockRejectedValue(new Error('network down'));
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      expect(result.errors).toBeDefined();
    });

    it('returns errors as plain { message } objects, not serialised Error objects', async () => {
      const verifyJwt = jest.fn().mockRejectedValue(new Error('network down'));
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      expect(result.errors).toEqual([{ message: 'network down' }]);
      // an Error would JSON-serialise to {} and lose the message
      expect(JSON.parse(JSON.stringify(result)).errors).toEqual([{ message: 'network down' }]);
    });

    it('passes the identity-service error text through when verification fails', async () => {
      const verifyJwt = jest
        .fn()
        .mockResolvedValue({ verified: false, error: "No verification method matching kid 'did:x#k'" });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      expect(result.checks[0].proof).toBe('NOK');
      expect(result.errors).toEqual([
        { message: "No verification method matching kid 'did:x#k'", code: 'ISSUER_KEY_UNRESOLVED' },
      ]);
    });

    it('does not add errors when verification succeeds', async () => {
      const verifyJwt = jest.fn().mockResolvedValue({ verified: true, payload: {} });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      expect(result.errors).toBeUndefined();
    });
  });

  describe('verifyCredential — validity window (outer JWT claims + VC dates, VERIFY_CLOCK_SKEW_SECONDS)', () => {
    const ORIGINAL_SKEW = process.env.VERIFY_CLOCK_SKEW_SECONDS;
    const nowS = () => Math.floor(Date.now() / 1000);
    afterEach(() => {
      if (ORIGINAL_SKEW === undefined) delete process.env.VERIFY_CLOCK_SKEW_SECONDS;
      else process.env.VERIFY_CLOCK_SKEW_SECONDS = ORIGINAL_SKEW;
    });

    const verifyJwtWith = async (payload: any) => {
      const verifyJwt = jest.fn().mockResolvedValue({ verified: true, payload });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c');
      return result.checks[0];
    };

    it('jwt_vc_json: expired outer JWT exp is NOK even though vc has no expirationDate', async () => {
      const check = await verifyJwtWith({ exp: nowS() - 3600, vc: { credentialSubject: {} } });
      expect(check.expired).toBe('NOK');
      expect(check.validFrom).toBe('OK');
      expect(check.proof).toBe('OK');
    });

    it('jwt_vc_json: the skew only forgives start dates; an outer exp in the past is expired', async () => {
      expect((await verifyJwtWith({ exp: nowS() - 30, vc: {} })).expired).toBe('NOK');
    });

    it('jwt_vc_json: future outer nbf is validFrom NOK; inside the default 300s skew it is OK', async () => {
      expect((await verifyJwtWith({ nbf: nowS() + 3600, vc: {} })).validFrom).toBe('NOK');
      expect((await verifyJwtWith({ nbf: nowS() + 30, vc: {} })).validFrom).toBe('OK');
      process.env.VERIFY_CLOCK_SKEW_SECONDS = '0';
      expect((await verifyJwtWith({ nbf: nowS() + 30, vc: {} })).validFrom).toBe('NOK');
    });

    it('jwt_vc_json: future outer iat and future vc.issuanceDate / validFrom are validFrom NOK', async () => {
      expect((await verifyJwtWith({ iat: nowS() + 3600, vc: {} })).validFrom).toBe('NOK');
      const future = new Date(Date.now() + 3600_000).toISOString();
      expect((await verifyJwtWith({ vc: { issuanceDate: future } })).validFrom).toBe('NOK');
      expect((await verifyJwtWith({ vc: { validFrom: future } })).validFrom).toBe('NOK');
    });

    it('jwt_vc_json: vc.expirationDate / validUntil still count alongside the outer claims', async () => {
      const past = new Date(Date.now() - 3600_000).toISOString();
      expect((await verifyJwtWith({ exp: nowS() + 3600, vc: { expirationDate: past } })).expired).toBe('NOK');
      expect((await verifyJwtWith({ vc: { validUntil: past } })).expired).toBe('NOK');
      expect((await verifyJwtWith({ exp: nowS() + 3600, vc: {} })).expired).toBe('OK');
    });

    it('an unparseable validity date is ignored: it neither fails the check nor sets a bound', async () => {
      const bad = await verifyJwtWith({ vc: { expirationDate: 'not-a-date', issuanceDate: 'nope' } });
      expect(bad).toMatchObject({ expired: 'OK', validFrom: 'OK' });
      // a parseable date next to it still counts
      const past = new Date(Date.now() - 3600_000).toISOString();
      expect((await verifyJwtWith({ vc: { expirationDate: 'not-a-date', validUntil: past } })).expired).toBe('NOK');
    });

    describe('validity window in the result', () => {
      const run = async (payload: any) => {
        const verifyJwt = jest.fn().mockResolvedValue({ verified: true, payload });
        const service = await makeService({ identityUtilsService: { verifyJwt } });
        return ((await service.verifyCredential('a.b.c')) as any).validity;
      };

      it('is the latest start and the earliest end of the outer claims and the VC dates', async () => {
        const iso = (s: number) => new Date(s * 1000).toISOString();
        const w = await run({
          nbf: 1_700_000_000,
          iat: 1_700_000_500,
          exp: 4_102_444_800,
          vc: { issuanceDate: iso(1_600_000_000), validUntil: iso(4_000_000_000) },
        });
        expect(w).toEqual({ notBefore: iso(1_700_000_500), notAfter: iso(4_000_000_000) });
      });

      it('is null for a date the credential does not carry or that does not parse', async () => {
        expect(await run({ vc: {} })).toEqual({ notBefore: null, notAfter: null });
        expect(await run({ vc: { expirationDate: 'not-a-date' } })).toEqual({ notBefore: null, notAfter: null });
      });
    });

    it('SD-JWT: the flat outer exp / nbf claims are checked too', async () => {
      const run = async (claims: any) => {
        const verifySdJwt = jest.fn().mockResolvedValue({ verified: true, claims });
        const service = await makeService({ identityUtilsService: { verifySdJwt } });
        return ((await service.verifyCredential('sd.jwt~d~')) as any).checks[0];
      };
      expect((await run({ exp: nowS() - 3600 })).expired).toBe('NOK');
      expect((await run({ nbf: nowS() + 3600 })).validFrom).toBe('NOK');
      const ok = await run({ exp: nowS() + 3600, nbf: nowS() - 3600 });
      expect(ok).toMatchObject({ expired: 'OK', validFrom: 'OK' });
    });

    it('mdoc is reported valid here (validityInfo is enforced inside verifyMdoc)', async () => {
      const verifyMdoc = jest.fn().mockResolvedValue({ verified: true, claims: { exp: 1 }, docType: 'x' });
      const service = await makeService({ identityUtilsService: { verifyMdoc } });
      const result: any = await service.verifyCredential('mdocbase64');
      expect(result.checks[0]).toMatchObject({ expired: 'OK', validFrom: 'OK' });
    });
  });

  describe('verifyCredential — direct verify without challenge/domain', () => {
    it('SD-JWT without options succeeds, passes no nonce/audience, and omits `replay` (binding not checked)', async () => {
      const verifySdJwt = jest.fn().mockResolvedValue({ verified: true, claims: {} });
      const service = await makeService({ identityUtilsService: { verifySdJwt } });
      const result: any = await service.verifyCredential('sd.jwt~disclosure~kb.jwt.x');
      expect(verifySdJwt).toHaveBeenCalledWith('sd.jwt~disclosure~kb.jwt.x', undefined, {
        nonce: undefined,
        audience: undefined,
      });
      expect(result.checks[0].proof).toBe('OK');
      expect(result.checks[0]).not.toHaveProperty('replay');
      expect(result.errors).toBeUndefined();
    });

    it('SD-JWT with challenge/domain reports replay OK / NOK from the key-binding result', async () => {
      const ok = await makeService({
        identityUtilsService: { verifySdJwt: jest.fn().mockResolvedValue({ verified: true, claims: {} }) },
      });
      const okRes: any = await ok.verifyCredential('sd.jwt~d~kb', undefined, { challenge: 'n', domain: 'd' });
      expect(okRes.checks[0]).toMatchObject({ proof: 'OK', replay: 'OK' });

      const bad = await makeService({
        identityUtilsService: {
          verifySdJwt: jest.fn().mockResolvedValue({ verified: false, error: 'KB-JWT nonce mismatch' }),
        },
      });
      const badRes: any = await bad.verifyCredential('sd.jwt~d~kb', undefined, { challenge: 'n' });
      expect(badRes.checks[0]).toMatchObject({ proof: 'NOK', replay: 'NOK' });
      expect(badRes.errors).toEqual([{ message: 'KB-JWT nonce mismatch', code: 'SIGNATURE_INVALID' }]);
    });

    it('SD-JWT: an issuer-signature failure is not reported as a replay failure', async () => {
      const service = await makeService({
        identityUtilsService: {
          verifySdJwt: jest.fn().mockResolvedValue({ verified: false, error: 'Issuer signature invalid: bad' }),
        },
      });
      const res: any = await service.verifyCredential('sd.jwt~d~kb', undefined, { challenge: 'n', domain: 'd' });
      expect(res.checks[0].proof).toBe('NOK');
      expect(res.checks[0]).not.toHaveProperty('replay');
    });

    it('an ldp credential with a credentialStatus is verified (the vc library needs a checkStatus function)', async () => {
      const did = { id: 'did:web:x', verificationMethod: [{ id: 'did:web:x#key-0', type: 'Ed25519VerificationKey2020' }] };
      const service: any = await makeService({ identityUtilsService: { resolveDID: jest.fn().mockResolvedValue(did) } });
      service.getSuite = jest.fn().mockResolvedValue({});
      service.map.vc = { verifyCredential: jest.fn().mockResolvedValue({ verified: true }) };
      const cred = {
        issuer: 'did:web:x',
        proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:web:x#key-0' },
        credentialStatus: { id: 'did:rcw:l#1', type: 'RevocationList2020Status' },
      };
      const result: any = await service.verifyCredential(cred);
      const { checkStatus } = service.map.vc.verifyCredential.mock.calls[0][0];
      expect(typeof checkStatus).toBe('function');
      expect(await checkStatus()).toEqual({ verified: true });
      expect(result.checks[0].proof).toBe('OK');
    });

    it('a JWT or ldp credential without options never reports replay', async () => {
      const verifyJwt = jest.fn().mockResolvedValue({ verified: true, payload: { vc: {} } });
      const service = await makeService({ identityUtilsService: { verifyJwt } });
      const result: any = await service.verifyCredential('a.b.c', undefined, undefined);
      expect(result.checks[0]).not.toHaveProperty('replay');
    });
  });

  describe('verify error bodies carry { message, code? }', () => {
    const jwtResult = async (res: any) => {
      const service = await makeService({ identityUtilsService: { verifyJwt: jest.fn().mockResolvedValue(res) } });
      return (await service.verifyCredential('a.b.c')) as any;
    };

    it('SIGNATURE_INVALID when the proof fails', async () => {
      const r = await jwtResult({ verified: false, error: 'signature verification failed' });
      expect(r.errors).toEqual([{ message: 'signature verification failed', code: 'SIGNATURE_INVALID' }]);
    });

    it('SIGNATURE_INVALID with a default message when identity-service gives no reason', async () => {
      const r = await jwtResult({ verified: false });
      expect(r.errors).toEqual([{ message: 'Signature verification failed', code: 'SIGNATURE_INVALID' }]);
    });

    it('ISSUER_KEY_UNRESOLVED when the issuer key cannot be found', async () => {
      const r = await jwtResult({ verified: false, error: "No verification method matching kid 'did:x#k'" });
      expect(r.errors).toEqual([
        { message: "No verification method matching kid 'did:x#k'", code: 'ISSUER_KEY_UNRESOLVED' },
      ]);
    });

    it('MALFORMED_CREDENTIAL when the token cannot be parsed', async () => {
      const r = await jwtResult({ verified: false, error: 'JWSInvalid: Invalid Compact JWS' });
      expect(r.errors[0].code).toBe('MALFORMED_CREDENTIAL');
    });

    it('omits code when the failure is transport-level / unknown', async () => {
      const r = await jwtResult({ verified: false, error: 'Error verifying JWT' });
      expect(r.errors).toEqual([{ message: 'Error verifying JWT' }]);
      const thrown = await makeService({
        identityUtilsService: { verifyJwt: jest.fn().mockRejectedValue(new Error('boom')) },
      });
      expect(((await thrown.verifyCredential('a.b.c')) as any).errors).toEqual([{ message: 'boom' }]);
    });

    it('ldp: ISSUER_KEY_UNRESOLVED when the issuer DID is unknown to identity-service', async () => {
      const resolveDID = jest.fn().mockRejectedValue(new NotFoundException('DID did:x:1 not found'));
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const cred: any = { issuer: 'did:x:1', proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:x:1#k' } };
      const r: any = await service.verifyCredential(cred);
      expect(r.errors).toEqual([{ message: 'DID did:x:1 not found', code: 'ISSUER_KEY_UNRESOLVED' }]);
    });

    it('ldp: an identity-service outage while resolving the issuer has no code', async () => {
      const resolveDID = jest.fn().mockRejectedValue(new InternalServerErrorException('Error resolving DID'));
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const cred: any = { issuer: 'did:x:1', proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:x:1#k' } };
      const r: any = await service.verifyCredential(cred);
      expect(r.errors).toEqual([{ message: 'Error resolving DID' }]);
    });

    it('JWT: unknown or unfetchable issuer DID is ISSUER_KEY_UNRESOLVED; identity-service db failure has no code', async () => {
      expect((await jwtResult({ verified: false, error: 'DID: did:x:1 not found' })).errors[0].code).toBe('ISSUER_KEY_UNRESOLVED');
      expect((await jwtResult({ verified: false, error: 'Error fetching DID: did:web:x from web' })).errors[0].code).toBe(
        'ISSUER_KEY_UNRESOLVED',
      );
      expect((await jwtResult({ verified: false, error: 'Error fetching DID: did:x:1 from db' })).errors[0]).not.toHaveProperty('code');
    });

    it('mdoc: "No documents in mdoc" is MALFORMED_CREDENTIAL', async () => {
      const service = await makeService({
        identityUtilsService: { verifyMdoc: jest.fn().mockResolvedValue({ verified: false, error: 'No documents in mdoc' }) },
      });
      expect(((await service.verifyCredential('mdocbase64')) as any).errors[0].code).toBe('MALFORMED_CREDENTIAL');
    });

    it('ldp: ISSUER_KEY_UNRESOLVED when the DID document has no matching verification method', async () => {
      const resolveDID = jest.fn().mockResolvedValue({ id: 'did:x:1', verificationMethod: [] });
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const cred: any = { issuer: 'did:x:1', proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:x:1#k' } };
      const r: any = await service.verifyCredential(cred);
      expect(r.errors[0].code).toBe('ISSUER_KEY_UNRESOLVED');
    });

    it('ldp: UNSUPPORTED_PROOF for an unknown Data Integrity cryptosuite', async () => {
      const resolveDID = jest.fn().mockResolvedValue({
        id: 'did:x:1',
        verificationMethod: [{ id: 'did:x:1#k', type: 'Multikey' }],
      });
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const cred: any = {
        issuer: 'did:x:1',
        proof: { type: 'DataIntegrityProof', cryptosuite: 'bbs-2023', verificationMethod: 'did:x:1#k' },
      };
      const r: any = await service.verifyCredential(cred);
      expect(r.errors).toEqual([{ message: "Cryptosuite 'bbs-2023' not supported", code: 'UNSUPPORTED_PROOF' }]);
    });

    it('ldp: UNSUPPORTED_PROOF for an unknown proof type', async () => {
      const resolveDID = jest.fn().mockResolvedValue({
        id: 'did:x:1',
        verificationMethod: [{ id: 'did:x:1#k', type: 'Ed25519VerificationKey2020' }],
      });
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const cred: any = { issuer: 'did:x:1', proof: { type: 'NoSuchSignature2099', verificationMethod: 'did:x:1#k' } };
      const r: any = await service.verifyCredential(cred);
      expect(r.errors[0].code).toBe('UNSUPPORTED_PROOF');
    });

    it('ldp: MALFORMED_CREDENTIAL when issuer or proof is missing', async () => {
      const service = await makeService();
      expect(((await service.verifyCredential({ proof: {} } as any)) as any).errors[0].code).toBe('MALFORMED_CREDENTIAL');
      expect(((await service.verifyCredential({ issuer: 'did:x:1' } as any)) as any).errors[0].code).toBe(
        'MALFORMED_CREDENTIAL',
      );
    });

    it('ldp: SIGNATURE_INVALID and validFrom/expired fields when the proof fails', async () => {
      const resolveDID = jest.fn().mockResolvedValue({ id: 'did:x:1', verificationMethod: [{ id: 'did:x:1#k' }] });
      const service = await makeService({ identityUtilsService: { resolveDID } });
      (service as any).getSuite = jest.fn().mockResolvedValue({});
      (service as any).map.vc = { verifyCredential: jest.fn().mockResolvedValue({ verified: false }) };
      const cred: any = {
        issuer: 'did:x:1',
        issuanceDate: new Date(Date.now() - 1000).toISOString(),
        proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:x:1#k' },
      };
      const r: any = await service.verifyCredential(cred);
      expect(r.checks[0]).toMatchObject({ proof: 'NOK', expired: 'OK', validFrom: 'OK' });
      expect(r.errors).toEqual([{ message: 'Proof verification failed', code: 'SIGNATURE_INVALID' }]);
    });
  });

  describe('verification logging never includes credential content', () => {
    it('does not log the verification result / claims on a failed ldp proof or on errors', async () => {
      const errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
      try {
        const resolveDID = jest.fn().mockResolvedValue({ id: 'did:x:1', verificationMethod: [{ id: 'did:x:1#k' }] });
        const verifyJwt = jest.fn().mockRejectedValue(new Error('boom'));
        const service = await makeService({ identityUtilsService: { resolveDID, verifyJwt } });
        (service as any).getSuite = jest.fn().mockResolvedValue({});
        (service as any).map.vc = {
          verifyCredential: jest
            .fn()
            .mockResolvedValue({ verified: false, results: [{ credential: { secret: 'TOP-SECRET-CLAIM' } }] }),
        };
        const cred: any = {
          issuer: 'did:x:1',
          credentialSubject: { secret: 'TOP-SECRET-CLAIM' },
          proof: { type: 'Ed25519Signature2020', verificationMethod: 'did:x:1#k' },
        };
        await service.verifyCredential(cred, 'ISSUED' as any);
        await service.verifyCredential('a.b.c'); // rejected identity call -> error path
        await service.verifyCredential({ type: ['VerifiablePresentation'], proof: { type: 'x' } } as any);

        expect(errorSpy).toHaveBeenCalled();
        const logged = JSON.stringify(errorSpy.mock.calls.map((c) => c.map((a) => (a instanceof Error ? a.message : a))));
        expect(logged).not.toContain('TOP-SECRET-CLAIM');
        expect(logged).toContain('Credential proof not verified (status: ISSUED)');
        // every call is a single string, never a trailing result/Error object
        expect(errorSpy.mock.calls.every((c) => c.length === 1 && typeof c[0] === 'string')).toBe(true);
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  describe('verifyPresentation — Ed25519Signature2020 from a did:jwk holder (Inji SDK)', () => {
    // The Brazil Inji SDK signs its VP with Ed25519Signature2020 using a fresh
    // Ed25519 key expressed as did:jwk. Real keys and real signatures here: a
    // mocked suite would prove nothing about whether a wallet's VP verifies.
    const CLIENT_ID = 'redirect_uri:https://verifier.example/vp/response';

    async function holder() {
      const { Ed25519VerificationKey2020 } = await import('@digitalbazaar/ed25519-verification-key-2020');
      const key: any = await Ed25519VerificationKey2020.generate();
      const jwk = key.toJwk({ publicKey: true });
      const did = `did:jwk:${Buffer.from(JSON.stringify(jwk)).toString('base64url')}`;
      key.id = `${did}#0`;
      key.controller = did;
      return { key, did };
    }

    async function signVp(service: any, signer: any, holderDid: string, { challenge = 'nonce-1', domain = CLIENT_ID } = {}) {
      const { Ed25519Signature2020 } = await import('@digitalbazaar/ed25519-signature-2020');
      const vc: any = await import('@digitalbazaar/vc');
      const presentation = {
        '@context': ['https://www.w3.org/2018/credentials/v1'],
        type: ['VerifiablePresentation'],
        holder: holderDid,
      };
      return vc.signPresentation({
        presentation,
        suite: new Ed25519Signature2020({ key: signer }),
        challenge,
        domain,
        documentLoader: service.getDocumentLoader(undefined),
      });
    }

    it('accepts a VP signed by the holder key, bound to this request', async () => {
      const service = await makeService();
      const { key, did } = await holder();
      const vp = await signVp(service, key, did);
      const result: any = await service.verifyCredential(vp, undefined, { challenge: 'nonce-1', domain: CLIENT_ID });
      expect(result.errors).toBeUndefined();
      expect(result.checks[0].proof).toBe('OK');
    });

    it('rejects a VP answering another request (challenge or domain)', async () => {
      const service = await makeService();
      const { key, did } = await holder();
      const vp = await signVp(service, key, did, { challenge: 'old-nonce' });
      const wrongChallenge: any = await service.verifyCredential(vp, undefined, { challenge: 'nonce-1', domain: CLIENT_ID });
      expect(wrongChallenge.checks?.[0]?.proof).not.toBe('OK');
      const vp2 = await signVp(service, key, did, { domain: 'OpenID4VP' });
      const wrongDomain: any = await service.verifyCredential(vp2, undefined, { challenge: 'nonce-1', domain: CLIENT_ID });
      expect(wrongDomain.checks?.[0]?.proof).not.toBe('OK');
    });

    it('rejects a VP signed by a key other than the one its did:jwk names', async () => {
      const service = await makeService();
      const claimed = await holder();
      const actual = await holder();
      actual.key.id = `${claimed.did}#0`;
      actual.key.controller = claimed.did;
      const vp = await signVp(service, actual.key, claimed.did);
      const result: any = await service.verifyCredential(vp, undefined, { challenge: 'nonce-1', domain: CLIENT_ID });
      expect(result.checks?.[0]?.proof).not.toBe('OK');
    });

    it('rejects a VP altered after signing', async () => {
      const service = await makeService();
      const { key, did } = await holder();
      const vp: any = await signVp(service, key, did);
      vp.holder = 'did:example:someone-else';
      const result: any = await service.verifyCredential(vp, undefined, { challenge: 'nonce-1', domain: CLIENT_ID });
      expect(result.checks?.[0]?.proof).not.toBe('OK');
    });
  });

  describe('verifyCredential — VerifiablePresentation (verifyPresentation)', () => {
    it('returns errors for an unsupported VP proof type', async () => {
      const service = await makeService();
      const vp = { type: ['VerifiablePresentation'], proof: { type: 'BbsBlsSignature2020' } };
      const result: any = await service.verifyCredential(vp as any);
      expect(result.errors).toEqual([{ message: "unsupported VP proof type 'BbsBlsSignature2020'" }]);
    });

    it('returns errors when the holder public key cannot be resolved', async () => {
      const resolveDID = jest.fn().mockResolvedValue({ verificationMethod: [] });
      const service = await makeService({ identityUtilsService: { resolveDID } });
      const vp = {
        type: ['VerifiablePresentation'],
        proof: { type: 'JsonWebSignature2020', verificationMethod: 'did:web:example.com#key-1' },
      };
      const result: any = await service.verifyCredential(vp as any);
      expect(resolveDID).toHaveBeenCalledWith('did:web:example.com');
      expect(result.errors).toBeDefined();
    });
  });
});
