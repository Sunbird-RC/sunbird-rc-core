import { VCStatus } from '@prisma/client';
import * as jsonld from 'jsonld';
import { CredentialsService } from './credentials.service';
import { StatusListService } from './utils/status-list.service';
import { listIdFromAddress } from './utils/status-list-uri';
import { RevocationList } from '../revocation-list/revocation-list.helper';

const ENTRY = {
  id: 'list-1#7',
  type: 'RevocationList2020Status',
  revocationListIndex: '7',
  revocationListCredential: 'list-1',
};

const services: CredentialsService[] = [];
afterAll(async () => {
  await Promise.all(services.map((s) => s.init()));
});

const build = ({ enabled = true, allowUnchecked = false, bit = { result: 'OK' } as any } = {}) => {
  process.env.STATUS_LIST_ENABLED = String(enabled);
  process.env.ALLOW_UNCHECKED_STATUS = String(allowUnchecked);
  const identity = {
    verifyJwt: jest.fn().mockResolvedValue({ verified: true, payload: { vc: { credentialStatus: ENTRY } } }),
    verifySdJwt: jest.fn().mockResolvedValue({ verified: true, claims: { credentialStatus: ENTRY } }),
    verifyMdoc: jest.fn().mockResolvedValue({ verified: true, claims: {}, docType: 'org.iso.18013.5.1.mDL' }),
  };
  const statusList = {
    checkBit: jest.fn().mockResolvedValue(bit),
    localListId: jest.fn((ref: string) => listIdFromAddress(ref)),
  };
  const service = new CredentialsService(
    {} as any,
    identity as any,
    {} as any,
    {} as any,
    {} as any,
    statusList as any
  );
  services.push(service);
  return { service, identity, statusList };
};

const JWT = 'aaa.bbb.ccc';
const SDJWT = 'aaa.bbb.ccc~disclosure~';
const MDOC = 'AAAA_bbbb-cccc';

const BITSTRING_ENTRY = {
  id: 'https://me/status-list/list-9#42',
  type: 'BitstringStatusListEntry',
  statusPurpose: 'revocation',
  statusListIndex: '42',
  statusListCredential: 'https://me/status-list/list-9',
};

describe('CredentialsService — tri-state status (JWT / SD-JWT / mdoc)', () => {
  afterAll(() => {
    delete process.env.STATUS_LIST_ENABLED;
    delete process.env.ALLOW_UNCHECKED_STATUS;
  });

  it('OK when the list says not revoked', async () => {
    const { service } = build();
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ revoked: 'OK', statusPolicy: 'OK' });
    expect(res.statusCheck).toMatchObject({ result: 'OK', accepted: true });
    expect(res.verified).toBe(true);
    expect(res.warnings).toBeUndefined();
  });

  it('FAILED + revoked NOK when the bit is set', async () => {
    const { service } = build({ bit: { result: 'FAILED', reason: 'REVOKED' } });
    const res: any = await service.verifyCredential(SDJWT);
    expect(res.checks[0]).toMatchObject({ revoked: 'NOK', statusPolicy: 'NOK' });
    expect(res.statusCheck).toMatchObject({ result: 'FAILED', accepted: false });
    expect(res.verified).toBe(false);
  });

  it('NOT_CHECKED is rejected by default when the list cannot be read', async () => {
    const { service } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.result).toBe('NOT_CHECKED');
    expect(res.checks[0].revoked).toBeUndefined();
    expect(res.statusCheck.details).toEqual([
      { purpose: 'revocation', result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' },
    ]);
    expect(res.verified).toBe(false);
    expect(res.warnings).toEqual(['status not checked: STATUS_RETRIEVAL_ERROR']);
  });

  it('ALLOW_UNCHECKED_STATUS=true accepts it but still reports NOT_CHECKED', async () => {
    const { service } = build({
      allowUnchecked: true,
      bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.result).toBe('NOT_CHECKED');
    expect(res.verified).toBe(true);
  });

  it('feature switched off: declared status is NOT_CHECKED/STATUS_DISABLED and rejected', async () => {
    const { service, statusList } = build({ enabled: false });
    const res: any = await service.verifyCredential(JWT);
    expect(statusList.checkBit).not.toHaveBeenCalled();
    expect(res.statusCheck.details[0].reason).toBe('STATUS_DISABLED');
    expect(res.verified).toBe(false);
  });

  describe('feature switched off, credential issued while it was on (it carries a status entry)', () => {
    it('a stored ISSUED credential is decided by its stored state: OK / DB_STATE, accepted', async () => {
      const { service, statusList } = build({ enabled: false });
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(statusList.checkBit).not.toHaveBeenCalled();
      expect(res.statusCheck).toMatchObject({ result: 'OK', accepted: true });
      expect(res.statusCheck.details).toEqual([{ purpose: 'revocation', result: 'OK', reason: 'DB_STATE' }]);
      expect(res.checks[0]).toMatchObject({ revoked: 'OK', statusPolicy: 'OK' });
      expect(res.verified).toBe(true);
    });

    it('a stored REVOKED credential is FAILED / REVOKED', async () => {
      const { service } = build({ enabled: false });
      const res: any = await service.verifyCredential(JWT, VCStatus.REVOKED);
      expect(res.statusCheck).toMatchObject({ result: 'FAILED', accepted: false });
      expect(res.statusCheck.details[0].reason).toBe('REVOKED');
      expect(res.checks[0]).toMatchObject({ revoked: 'NOK', statusPolicy: 'NOK' });
      expect(res.verified).toBe(false);
    });

    it('a stored SUSPENDED credential is FAILED / SUSPENDED', async () => {
      const { service } = build({ enabled: false });
      const res: any = await service.verifyCredential(JWT, VCStatus.SUSPENDED);
      expect(res.statusCheck).toMatchObject({ result: 'FAILED', accepted: false });
      expect(res.statusCheck.details[0].reason).toBe('SUSPENDED');
      expect(res.verified).toBe(false);
    });

    it('a stored state that is not final (PENDING) is not trusted: still NOT_CHECKED / STATUS_DISABLED, rejected', async () => {
      const { service } = build({ enabled: false });
      const res: any = await service.verifyCredential(JWT, VCStatus.PENDING);
      expect(res.statusCheck.details[0].reason).toBe('STATUS_DISABLED');
      expect(res.verified).toBe(false);
    });

    it('with no stored record (a credential sent in the body) nothing can decide: NOT_CHECKED / STATUS_DISABLED, rejected', async () => {
      const { service } = build({ enabled: false });
      const res: any = await service.verifyCredential(JWT);
      expect(res.statusCheck).toMatchObject({ result: 'NOT_CHECKED', accepted: false });
      expect(res.statusCheck.details[0].reason).toBe('STATUS_DISABLED');
      expect(res.verified).toBe(false);
    });

    it('with ALLOW_UNCHECKED_STATUS a body-verified credential is accepted but still reported NOT_CHECKED', async () => {
      const { service } = build({ enabled: false, allowUnchecked: true });
      const res: any = await service.verifyCredential(JWT);
      expect(res.statusCheck).toMatchObject({ result: 'NOT_CHECKED', accepted: true });
      expect(res.verified).toBe(true);
    });
  });

  it('unknown status entry type is NOT_CHECKED/UNSUPPORTED_TYPE and rejected', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: { vc: { credentialStatus: { ...ENTRY, type: 'SomethingNew2030' } } },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.details[0].reason).toBe('UNSUPPORTED_TYPE');
    expect(res.verified).toBe(false);
  });

  it('malformed index is NOT_CHECKED/MALFORMED_VALUE_ERROR', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: { vc: { credentialStatus: { ...ENTRY, revocationListIndex: 'abc' } } },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.details[0].reason).toBe('MALFORMED_VALUE_ERROR');
  });

  it('new BitstringStatusListEntry: looks up the local list behind its URL, with its purpose', async () => {
    const { service, identity, statusList } = build({ bit: { result: 'FAILED', reason: 'REVOKED' } });
    identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: { credentialStatus: BITSTRING_ENTRY } } });
    const res: any = await service.verifyCredential(JWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('list-9', 42, 'revocation', expect.any(Function));
    expect(res.checks[0]).toMatchObject({ revoked: 'NOK' });
    expect(res.statusCheck).toMatchObject({ result: 'FAILED' });
  });

  it('entry pointing at another host whose list is not here is NOT_CHECKED/REMOTE_LIST_NOT_SUPPORTED, rejected', async () => {
    process.env.STATUS_LIST_BASE_URL = 'https://me.example/credentials/status-list';
    const { service, identity, statusList } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: { vc: { credentialStatus: { ...BITSTRING_ENTRY, statusListCredential: 'https://other.example/l/1' } } },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('1', 42, 'revocation', expect.any(Function));
    expect(res.statusCheck.details[0].reason).toBe('REMOTE_LIST_NOT_SUPPORTED');
    expect(res.verified).toBe(false);
    delete process.env.STATUS_LIST_BASE_URL;
  });

  describe('a list is found by its id, whatever address was signed into the credential', () => {
    afterEach(() => {
      delete process.env.STATUS_LIST_BASE_URL;
      delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
    });
    const credentialWith = (identity: any, address: string) =>
      identity.verifyJwt.mockResolvedValue({
        verified: true,
        payload: { vc: { credentialStatus: { ...BITSTRING_ENTRY, statusListCredential: address } } },
      });

    it('a credential issued under an earlier public URL still resolves its list', async () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://new-host.example';
      const { service, identity, statusList } = build();
      credentialWith(identity, 'https://old-host.example/credentials/status-list/did%3Arcw%3Alist-1');
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(statusList.checkBit).toHaveBeenCalledWith('did:rcw:list-1', 42, 'revocation', expect.any(Function));
      expect(res.statusCheck.result).toBe('OK');
      expect(res.verified).toBe(true);
    });

    it('a revocation is still found through the earlier address', async () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://new-host.example';
      const { service, identity } = build({ bit: { result: 'FAILED', reason: 'REVOKED' } });
      credentialWith(identity, 'https://old-host.example/credentials/status-list/did%3Arcw%3Alist-1');
      const res: any = await service.verifyCredential(JWT);
      expect(res.checks[0].revoked).toBe('NOK');
      expect(res.verified).toBe(false);
    });

    it('a custom STATUS_LIST_BASE_URL path does not matter either', async () => {
      process.env.STATUS_LIST_BASE_URL = 'https://cdn.example/lists';
      const { service, identity, statusList } = build();
      credentialWith(identity, 'https://other-cdn.example/somewhere/else/did%3Arcw%3Alist-2');
      await service.verifyCredential(JWT);
      expect(statusList.checkBit).toHaveBeenCalledWith('did:rcw:list-2', 42, 'revocation', expect.any(Function));
    });

    it('an address under this service whose list is not found stays STATUS_RETRIEVAL_ERROR', async () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://me.example';
      const { service, identity } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
      credentialWith(identity, 'https://me.example/credentials/status-list/did%3Arcw%3Amissing');
      const res: any = await service.verifyCredential(JWT);
      expect(res.statusCheck.details[0].reason).toBe('STATUS_RETRIEVAL_ERROR');
    });

    it('an address with no list id is NOT_CHECKED/REMOTE_LIST_NOT_SUPPORTED, never looked up', async () => {
      const { service, identity, statusList } = build();
      credentialWith(identity, 'https://other.example/');
      const res: any = await service.verifyCredential(JWT);
      expect(statusList.checkBit).not.toHaveBeenCalled();
      expect(res.statusCheck.details[0].reason).toBe('REMOTE_LIST_NOT_SUPPORTED');
    });
  });

  it('Bitstring entry with no index is NOT_CHECKED/MALFORMED_VALUE_ERROR', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: { vc: { credentialStatus: { ...BITSTRING_ENTRY, statusListIndex: undefined } } },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.details[0].reason).toBe('MALFORMED_VALUE_ERROR');
  });

  it('several entries (e.g. revocation + suspension): any FAILED fails, any unchecked is NOT_CHECKED', async () => {
    const { service, identity, statusList } = build();
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: {
        vc: {
          credentialStatus: [
            BITSTRING_ENTRY,
            { ...BITSTRING_ENTRY, statusPurpose: 'suspension', statusListIndex: '43' },
          ],
        },
      },
    });
    statusList.checkBit
      .mockResolvedValueOnce({ result: 'OK' })
      .mockResolvedValueOnce({ result: 'FAILED', reason: 'REVOKED' });
    const res: any = await service.verifyCredential(JWT);
    expect(res.statusCheck.result).toBe('FAILED');
    expect(res.statusCheck.details.map((d: any) => d.purpose)).toEqual(['revocation', 'suspension']);
  });

  it('no credentialStatus: NOT_CHECKED/NO_STATUS_ENTRY, accepted with a warning', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: {} } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ statusPolicy: 'OK' });
    expect(res.statusCheck).toMatchObject({ result: 'NOT_CHECKED', accepted: true });
    expect(res.checks[0].revoked).toBeUndefined();
    expect(res.verified).toBe(true);
    expect(res.warnings).toEqual(['status not checked: NO_STATUS_ENTRY']);
  });

  it('mdoc: NOT_CHECKED/UNSUPPORTED_FORMAT, accepted with a warning', async () => {
    const { service, statusList } = build();
    const res: any = await service.verifyCredential(MDOC);
    expect(statusList.checkBit).not.toHaveBeenCalled();
    expect(res.statusCheck.details[0]).toEqual({
      purpose: 'revocation',
      result: 'NOT_CHECKED',
      reason: 'UNSUPPORTED_FORMAT',
    });
    expect(res.verified).toBe(true);
    expect(res.docType).toBe('org.iso.18013.5.1.mDL');
  });

  it('bad signature: verified is false even when status is OK', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({ verified: false, payload: { vc: { credentialStatus: ENTRY } } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0].proof).toBe('NOK');
    expect(res.verified).toBe(false);
  });

  it('expired credential: verified is false', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue({
      verified: true,
      payload: { vc: { expirationDate: '2000-01-01T00:00:00Z', credentialStatus: ENTRY } },
    });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0].expired).toBe('NOK');
    expect(res.verified).toBe(false);
  });

  describe('verify-by-id (stored lifecycle status is the source of truth)', () => {
    it('REVOKED in the DB is FAILED even if the list could not be read', async () => {
      const { service } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
      const res: any = await service.verifyCredential(JWT, VCStatus.REVOKED);
      expect(res.checks[0]).toMatchObject({ revoked: 'NOK' });
      expect(res.statusCheck).toMatchObject({ result: 'FAILED' });
      expect(res.status).toBe('REVOKED');
      expect(res.verified).toBe(false);
    });

    it('ISSUED in the DB never turns an unreadable list into OK: the list decides when there is an entry', async () => {
      const { service } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(res.statusCheck.result).toBe('NOT_CHECKED');
      expect(res.statusCheck.details[0].reason).toBe('STATUS_RETRIEVAL_ERROR');
      expect(res.verified).toBe(false);
    });

    it('ISSUED in the DB changes nothing when the list says OK', async () => {
      const { service } = build();
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(res.checks[0]).toMatchObject({ revoked: 'OK' });
      expect(res.statusCheck).toMatchObject({ result: 'OK' });
      expect(res.verified).toBe(true);
    });

    it('with no status entry the stored state is the status: ISSUED is OK/DB_STATE, with revoked OK as before', async () => {
      const { service, identity, statusList } = build();
      identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: {} } });
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(statusList.checkBit).not.toHaveBeenCalled();
      expect(res.checks[0]).toMatchObject({ revoked: 'OK' });
      expect(res.statusCheck).toMatchObject({ result: 'OK' });
      expect(res.statusCheck.details).toEqual([{ purpose: 'revocation', result: 'OK', reason: 'DB_STATE' }]);
      expect(res.verified).toBe(true);
      expect(res.warnings).toBeUndefined();
    });

    it('with no status entry, REVOKED in the DB is FAILED with a single REVOKED detail', async () => {
      const { service, identity } = build();
      identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: {} } });
      const res: any = await service.verifyCredential(JWT, VCStatus.REVOKED);
      expect(res.checks[0]).toMatchObject({ revoked: 'NOK' });
      expect(res.statusCheck).toMatchObject({ result: 'FAILED' });
      expect(res.statusCheck.details).toEqual([{ purpose: 'revocation', result: 'FAILED', reason: 'REVOKED' }]);
      expect(res.verified).toBe(false);
    });

    it('with no status entry and no stored state (verifying a presented credential) it stays NOT_CHECKED', async () => {
      const { service, identity } = build();
      identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: {} } });
      const res: any = await service.verifyCredential(JWT);
      expect(res.statusCheck.result).toBe('NOT_CHECKED');
      expect(res.checks[0].revoked).toBeUndefined();
    });

    it('mdoc verified by id uses the stored state; a presented mdoc is NOT_CHECKED', async () => {
      const { service } = build();
      const byId: any = await service.verifyCredential(MDOC, VCStatus.ISSUED);
      expect(byId.statusCheck.details[0]).toMatchObject({ result: 'OK', reason: 'DB_STATE' });
      const presented: any = await service.verifyCredential(MDOC);
      expect(presented.statusCheck.details[0]).toMatchObject({ result: 'NOT_CHECKED', reason: 'UNSUPPORTED_FORMAT' });
    });

    it('ISSUED in the DB but bit set on the list is still FAILED', async () => {
      const { service } = build({ bit: { result: 'FAILED', reason: 'REVOKED' } });
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(res.statusCheck.result).toBe('FAILED');
    });
  });
});

describe('CredentialsService — JSON-LD (ldp_vc) credential with credentialStatus', () => {
  const ISSUER = 'did:example:issuer';
  const V1 = 'https://www.w3.org/2018/credentials/v1';
  const V2 = 'https://www.w3.org/ns/credentials/v2';
  const RL2020 = 'https://w3id.org/vc-revocation-list-2020/v1';
  const bitstring = { id: 'did:rcw:list#7', type: 'BitstringStatusListEntry', statusPurpose: 'revocation', statusListIndex: '7', statusListCredential: 'did:rcw:list' };
  const legacy = { id: 'did:rcw:list#7', type: 'RevocationList2020Status', revocationListIndex: '7', revocationListCredential: 'did:rcw:list' };

  let service: CredentialsService;
  let statusList: any;
  let signed: (context: string[], status: any, v2?: boolean) => Promise<any>;

  beforeAll(async () => {
    const b = build();
    service = b.service;
    statusList = b.statusList;
    await service.init();
    const { Ed25519VerificationKey2020 } = await import('@digitalbazaar/ed25519-verification-key-2020');
    const key = await Ed25519VerificationKey2020.generate({ controller: ISSUER, id: `${ISSUER}#k1` });
    const didDoc: any = {
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/ed25519-2020/v1'],
      id: ISSUER,
      verificationMethod: [await key.export({ publicKey: true })],
      assertionMethod: [`${ISSUER}#k1`],
    };
    (b.identity as any).resolveDID = jest.fn().mockResolvedValue(didDoc);
    jest.spyOn(jsonld.documentLoaders, 'node').mockReturnValue(async (url: string) => {
      throw new Error(`network fetch attempted for ${url}`);
    });
    signed = async (context, status, v2 = false) => {
      const suite = new (service.map as any).Ed25519Signature2020({ key });
      return service.map.vc.issue({
        credential: {
          '@context': context,
          id: 'urn:uuid:11111111-1111-1111-1111-111111111111',
          type: ['VerifiableCredential'],
          issuer: ISSUER,
          ...(v2 ? { validFrom: new Date().toISOString() } : { issuanceDate: new Date().toISOString() }),
          credentialSubject: { id: 'did:example:subject' },
          credentialStatus: status,
        },
        suite,
        documentLoader: service.getDocumentLoader(didDoc),
      });
    };
  });
  afterAll(() => jest.restoreAllMocks());

  it.each([
    ['VC 2.0 + BitstringStatusListEntry', [V2], bitstring, true],
    ['VC 1.1 + RevocationList2020 (credentials issued before the change)', [V1, RL2020], legacy, false],
  ])('%s: signature verifies and the list decides the status', async (_name, context, entry, v2) => {
    const vc = await signed(context as string[], entry, v2 as boolean);

    statusList.checkBit.mockResolvedValue({ result: 'OK' });
    const ok: any = await service.verifyCredential(vc);
    expect(ok.checks[0]).toMatchObject({ proof: 'OK' });
    expect(ok.statusCheck).toMatchObject({ result: 'OK' });
    expect(ok.verified).toBe(true);

    statusList.checkBit.mockResolvedValue({ result: 'FAILED', reason: 'REVOKED' });
    const revoked: any = await service.verifyCredential(vc);
    expect(revoked.checks[0]).toMatchObject({ proof: 'OK', revoked: 'NOK' });
    expect(revoked.statusCheck).toMatchObject({ result: 'FAILED' });
    expect(revoked.verified).toBe(false);
  });

  it('a VC 1.1 credential cannot be signed with a status entry: safe mode refuses (why issuance upgrades it to VC 2.0)', async () => {
    await expect(signed([V1], bitstring)).rejects.toThrow(/Safe mode/);
  });

  it('a tampered credential fails the proof even though its status is OK', async () => {
    const vc = await signed([V2], bitstring, true);
    statusList.checkBit.mockResolvedValue({ result: 'OK' });
    vc.credentialSubject.id = 'did:example:someone-else';
    const res: any = await service.verifyCredential(vc);
    expect(res.checks[0].proof).toBe('NOK');
    expect(res.verified).toBe(false);
  });
});

describe('CredentialsService — SD-JWT VC status.status_list (IETF Token Status List)', () => {
  const URI = 'https://me.example/credentials/status-list/did:rcw:list-5/token';
  const sdJwt = (claims: any) => ({ verified: true, claims: { iss: 'did:rcw:issuer', ...claims } });
  beforeEach(() => (process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://me.example'));
  afterEach(() => delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL);

  it('checks the local list behind the token URI, at idx', async () => {
    const { service, identity, statusList } = build();
    identity.verifySdJwt.mockResolvedValue(sdJwt({ status: { status_list: { idx: 11, uri: URI } } }));
    const res: any = await service.verifyCredential(SDJWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('did:rcw:list-5', 11, 'revocation', expect.any(Function));
    expect(res.statusCheck.result).toBe('OK');
  });

  it('a revoked bit fails the credential', async () => {
    const { service, identity } = build({ bit: { result: 'FAILED', reason: 'REVOKED' } });
    identity.verifySdJwt.mockResolvedValue(sdJwt({ status: { status_list: { idx: 11, uri: URI } } }));
    const res: any = await service.verifyCredential(SDJWT);
    expect(res.checks[0]).toMatchObject({ revoked: 'NOK' });
    expect(res.statusCheck).toMatchObject({ result: 'FAILED' });
    expect(res.verified).toBe(false);
  });

  it('is preferred over the W3C credentialStatus when both are present (one check, not two)', async () => {
    const { service, identity, statusList } = build();
    identity.verifySdJwt.mockResolvedValue(
      sdJwt({ status: { status_list: { idx: 11, uri: URI } }, credentialStatus: { ...BITSTRING_ENTRY } })
    );
    await service.verifyCredential(SDJWT);
    expect(statusList.checkBit).toHaveBeenCalledTimes(1);
    expect(statusList.checkBit.mock.calls[0][1]).toBe(11);
  });

  it('SD-JWTs issued before it existed (only credentialStatus) are still checked', async () => {
    const { service, identity, statusList } = build();
    identity.verifySdJwt.mockResolvedValue(sdJwt({ credentialStatus: { ...BITSTRING_ENTRY } }));
    await service.verifyCredential(SDJWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('list-9', 42, 'revocation', expect.any(Function));
  });

  it('a token URI on another host whose list is not here is NOT_CHECKED/REMOTE_LIST_NOT_SUPPORTED, rejected', async () => {
    const { service, identity, statusList } = build({ bit: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
    identity.verifySdJwt.mockResolvedValue(
      sdJwt({ status: { status_list: { idx: 1, uri: 'https://other.example/credentials/status-list/x/token' } } })
    );
    const res: any = await service.verifyCredential(SDJWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('x', 1, 'revocation', expect.any(Function));
    expect(res.statusCheck.details[0].reason).toBe('REMOTE_LIST_NOT_SUPPORTED');
    expect(res.verified).toBe(false);
  });

  it('a token URI issued under an earlier public URL still resolves its list', async () => {
    const { service, identity, statusList } = build();
    identity.verifySdJwt.mockResolvedValue(
      sdJwt({ status: { status_list: { idx: 11, uri: 'https://old-host.example/credentials/status-list/did%3Arcw%3Alist-5/token' } } })
    );
    const res: any = await service.verifyCredential(SDJWT);
    expect(statusList.checkBit).toHaveBeenCalledWith('did:rcw:list-5', 11, 'revocation', expect.any(Function));
    expect(res.statusCheck.result).toBe('OK');
  });

  it('a malformed reference (idx not a whole number) is MALFORMED_VALUE_ERROR', async () => {
    const { service, identity } = build();
    identity.verifySdJwt.mockResolvedValue(sdJwt({ status: { status_list: { idx: 'x', uri: URI } } }));
    const res: any = await service.verifyCredential(SDJWT);
    expect(res.statusCheck.details[0].reason).toBe('MALFORMED_VALUE_ERROR');
  });

  it("the list is verified against the credential's own issuer (iss)", async () => {
    const { service, identity, statusList } = build();
    identity.verifySdJwt.mockResolvedValue(sdJwt({ status: { status_list: { idx: 11, uri: URI } } }));
    jest.spyOn(service, 'verifyCredential');
    const verifyList = jest.spyOn(service, 'verifyStatusListCredential').mockResolvedValue(null);
    await service.verifyCredential(SDJWT);
    const closure = statusList.checkBit.mock.calls[0][3];
    await closure({ id: 'l' });
    expect(verifyList).toHaveBeenCalledWith({ id: 'l' }, 'did:rcw:issuer');
  });
});

describe('CredentialsService — validity dates', () => {
  const inSeconds = (n: number) => Math.floor(Date.now() / 1000) + n;
  afterEach(() => delete process.env.VERIFY_CLOCK_SKEW_SECONDS);

  const jwt = (payload: any, vc: any = {}) => ({ verified: true, payload: { vc: { credentialStatus: ENTRY, ...vc }, ...payload } });

  it('a credential that is not valid yet (nbf in the future) is rejected although signature and status are fine', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({ nbf: inSeconds(3600) }));
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ proof: 'OK', validFrom: 'NOK' });
    expect(res.statusCheck).toMatchObject({ result: 'OK' });
    expect(res.verified).toBe(false);
  });

  it('a start time inside the clock skew (default 5 minutes) is accepted', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({ nbf: inSeconds(60) }));
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0].validFrom).toBe('OK');
    expect(res.verified).toBe(true);
  });

  it('the skew is configurable', async () => {
    process.env.VERIFY_CLOCK_SKEW_SECONDS = '0';
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({ nbf: inSeconds(60) }));
    expect(((await service.verifyCredential(JWT)) as any).checks[0].validFrom).toBe('NOK');
  });

  it('VC 2.0 validFrom inside the credential is checked too', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({}, { validFrom: new Date(Date.now() + 3600 * 1000).toISOString() }));
    expect(((await service.verifyCredential(JWT)) as any).checks[0].validFrom).toBe('NOK');
  });

  it('VC 1.1 issuanceDate in the future is checked', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({}, { issuanceDate: new Date(Date.now() + 3600 * 1000).toISOString() }));
    expect(((await service.verifyCredential(JWT)) as any).checks[0].validFrom).toBe('NOK');
  });

  it('no start date at all is accepted', async () => {
    const { service } = build();
    expect(((await service.verifyCredential(JWT)) as any).checks[0].validFrom).toBe('OK');
  });

  it("the JWT's own exp is honoured (it was ignored whenever a vc claim was present)", async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({ exp: inSeconds(-3600) }));
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0].expired).toBe('NOK');
    expect(res.verified).toBe(false);
  });

  it('VC 2.0 validUntil inside the credential is honoured', async () => {
    const { service, identity } = build();
    identity.verifyJwt.mockResolvedValue(jwt({}, { validUntil: '2000-01-01T00:00:00Z' }));
    expect(((await service.verifyCredential(JWT)) as any).checks[0].expired).toBe('NOK');
  });

  it('SD-JWT nbf and exp are honoured', async () => {
    const { service, identity } = build();
    identity.verifySdJwt.mockResolvedValue({ verified: true, claims: { iss: 'did:i', credentialStatus: ENTRY, nbf: inSeconds(3600) } });
    expect(((await service.verifyCredential(SDJWT)) as any).checks[0].validFrom).toBe('NOK');
    identity.verifySdJwt.mockResolvedValue({ verified: true, claims: { iss: 'did:i', credentialStatus: ENTRY, exp: inSeconds(-5) } });
    expect(((await service.verifyCredential(SDJWT)) as any).checks[0].expired).toBe('NOK');
  });
});

describe('CredentialsService.verifyStatusListCredential', () => {
  afterEach(() => {
    delete process.env.STATUS_TRUSTED_ISSUERS;
    delete process.env.VERIFY_CLOCK_SKEW_SECONDS;
  });
  const list = (over: any = {}) => ({
    id: 'https://me/status-list/l1',
    issuer: 'did:rcw:issuer',
    validFrom: '2020-01-01T00:00:00.000Z',
    credentialSubject: { encodedList: 'uH4sI' },
    proof: { proofValue: 'sig-1' },
    ...over,
  });
  const make = (proofOk = true) => {
    const { service } = build();
    const verify = jest.spyOn(service, 'verifyCredential').mockResolvedValue({ checks: [{ proof: proofOk ? 'OK' : 'NOK' }] } as any);
    return { service, verify };
  };

  it("accepts a list from the credential's own issuer with a valid signature", async () => {
    const { service, verify } = make();
    expect(await service.verifyStatusListCredential(list(), 'did:rcw:issuer')).toBeNull();
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it('accepts an issuer object as well as a string', async () => {
    const { service } = make();
    expect(await service.verifyStatusListCredential(list({ issuer: { id: 'did:rcw:issuer' } }), 'did:rcw:issuer')).toBeNull();
  });

  it('rejects a list published by a different issuer', async () => {
    const { service, verify } = make();
    expect(await service.verifyStatusListCredential(list({ issuer: 'did:rcw:mallory' }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
    expect(verify).not.toHaveBeenCalled();
  });

  it('accepts a different issuer only when it is on the trusted list (STATUS_TRUSTED_ISSUERS)', async () => {
    process.env.STATUS_TRUSTED_ISSUERS = 'did:web:status.example, did:rcw:other';
    const { service } = make();
    expect(await service.verifyStatusListCredential(list({ issuer: 'did:web:status.example' }), 'did:rcw:issuer')).toBeNull();
    expect(await service.verifyStatusListCredential(list({ issuer: 'did:rcw:mallory' }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('rejects when the credential has no known issuer (nothing to trust the list against)', async () => {
    const { service } = make();
    expect(await service.verifyStatusListCredential(list(), undefined)).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('rejects a missing list', async () => {
    const { service } = make();
    expect(await service.verifyStatusListCredential(null, 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('rejects a list that is not valid yet, or already expired (VC 2.0 and legacy date names)', async () => {
    const { service } = make();
    const future = new Date(Date.now() + 3600 * 1000).toISOString();
    const past = new Date(Date.now() - 3600 * 1000).toISOString();
    expect(await service.verifyStatusListCredential(list({ validFrom: future }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
    expect(await service.verifyStatusListCredential(list({ validFrom: undefined, issuanceDate: future }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
    expect(await service.verifyStatusListCredential(list({ validUntil: past }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
    expect(await service.verifyStatusListCredential(list({ expirationDate: past }), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('tolerates clock skew on the list dates', async () => {
    const { service } = make();
    const soon = new Date(Date.now() + 60 * 1000).toISOString();
    expect(await service.verifyStatusListCredential(list({ validFrom: soon }), 'did:rcw:issuer')).toBeNull();
  });

  it('rejects an invalid signature', async () => {
    const { service } = make(false);
    expect(await service.verifyStatusListCredential(list(), 'did:rcw:issuer')).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('a verified list is not verified again for a minute, but a changed list is', async () => {
    const { service, verify } = make();
    await service.verifyStatusListCredential(list(), 'did:rcw:issuer');
    await service.verifyStatusListCredential(list(), 'did:rcw:issuer');
    expect(verify).toHaveBeenCalledTimes(1);
    await service.verifyStatusListCredential(list({ credentialSubject: { encodedList: 'uChanged' } }), 'did:rcw:issuer');
    expect(verify).toHaveBeenCalledTimes(2);
  });

  it('a failure is not remembered: the next call tries again', async () => {
    const { service, verify } = make(false);
    await service.verifyStatusListCredential(list(), 'did:rcw:issuer');
    await service.verifyStatusListCredential(list(), 'did:rcw:issuer');
    expect(verify).toHaveBeenCalledTimes(2);
  });
});

describe('CredentialsService — a real signed Bitstring status list credential', () => {
  const ISSUER = 'did:example:issuer';
  let service: CredentialsService;
  let signList: (encodedList: string, over?: any) => Promise<any>;

  beforeAll(async () => {
    const b = build();
    service = b.service;
    await service.init();
    const { Ed25519VerificationKey2020 } = await import('@digitalbazaar/ed25519-verification-key-2020');
    const key = await Ed25519VerificationKey2020.generate({ controller: ISSUER, id: `${ISSUER}#k1` });
    const didDoc: any = {
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/ed25519-2020/v1'],
      id: ISSUER,
      verificationMethod: [await key.export({ publicKey: true })],
      assertionMethod: [`${ISSUER}#k1`],
    };
    (b.identity as any).resolveDID = jest.fn().mockResolvedValue(didDoc);
    jest.spyOn(jsonld.documentLoaders, 'node').mockReturnValue(async (url: string) => {
      throw new Error(`network fetch attempted for ${url}`);
    });
    const lists = new StatusListService({} as any, {} as any, {} as any);
    signList = async (encodedList, over = {}) => {
      const credential = (lists as any).listSkeleton(true, 'https://me.example/credentials/status-list/l1', ISSUER, encodedList);
      delete credential.proof;
      Object.assign(credential, over);
      const suite = new (service.map as any).Ed25519Signature2020({ key });
      return service.map.vc.issue({ credential, suite, documentLoader: service.getDocumentLoader(didDoc) });
    };
  });
  afterAll(() => jest.restoreAllMocks());

  const realList = async () => {
    const list = new RevocationList({ length: 131072 });
    list.setRevoked(42, true);
    return list.encodeMultibase();
  };

  it('signs offline (the VC 2.0 context defines the list terms, including ttl) and verifies', async () => {
    const signedList = await signList(await realList());
    expect(signedList.credentialSubject).toMatchObject({ type: 'BitstringStatusList', statusPurpose: 'revocation', ttl: 300000 });
    const res: any = await service.verifyCredential(signedList);
    expect(res.checks[0].proof).toBe('OK');
  });

  it("the verifier's own check of the list accepts it", async () => {
    expect(await service.verifyStatusListCredential(await signList(await realList()), ISSUER)).toBeNull();
  });

  it('a list with a bit flipped after signing is caught: STATUS_VERIFICATION_ERROR', async () => {
    const signedList = await signList(await realList());
    const tampered = new RevocationList({ length: 131072 });
    tampered.setRevoked(43, true);
    signedList.credentialSubject.encodedList = await tampered.encodeMultibase();
    expect(await service.verifyStatusListCredential(signedList, ISSUER)).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('a list signed for another issuer is refused even though its signature is valid', async () => {
    const signedList = await signList(await realList());
    expect(await service.verifyStatusListCredential(signedList, 'did:example:someone-else')).toBe('STATUS_VERIFICATION_ERROR');
  });

  it('a list that expired is refused', async () => {
    const signedList = await signList(await realList(), { validUntil: '2000-01-01T00:00:00Z' });
    expect(await service.verifyStatusListCredential(signedList, ISSUER)).toBe('STATUS_VERIFICATION_ERROR');
  });
});

describe('CredentialsService.verifyStatusListCredential — lists stored the old way', () => {
  it('verifies the real proof and the context that was signed, not the stored [ {}, proof ] copy', async () => {
    const { service } = build();
    const verify = jest.spyOn(service, 'verifyCredential').mockResolvedValue({ checks: [{ proof: 'OK' }] } as any);
    const real = { type: 'Ed25519Signature2020', proofValue: 'z123' };
    const stored = {
      id: 'https://me/status-list/l-array',
      issuer: 'did:rcw:issuer',
      validFrom: '2020-01-01T00:00:00.000Z',
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      credentialSubject: { encodedList: 'uArray' },
      proof: [{}, real],
    };
    expect(await service.verifyStatusListCredential(stored, 'did:rcw:issuer')).toBeNull();
    expect(verify).toHaveBeenCalledWith({
      ...stored,
      '@context': ['https://www.w3.org/ns/credentials/v2', 'https://w3id.org/security/suites/ed25519-2020/v1'],
      proof: real,
    });
  });
});

