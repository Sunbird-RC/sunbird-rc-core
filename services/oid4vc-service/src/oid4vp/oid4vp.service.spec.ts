import { readFileSync } from 'fs';
import { join } from 'path';
import * as bs58 from 'bs58';
// oid4vp.service.ts transitively imports @auth0/mdl (via mdoc-presentation.util.ts)
// for the mso_mdoc presentation path, which this suite doesn't exercise.
// @auth0/mdl's cose-kit dependency uses a Node "imports" subpath
// (#runtime/pkijs.js) that jest's resolver can't load, so stub it out here
// rather than pull the whole COSE/CBOR chain into these request-object tests.
jest.mock('@auth0/mdl', () => ({ Verifier: class {} }), { virtual: true });
jest.mock('@auth0/mdl/lib/cbor', () => ({ cborEncode: jest.fn(), DataItem: {} }), { virtual: true });
jest.mock('./mdoc-presentation.util', () => ({
  buildSessionTranscript: jest.fn(),
  verifyMdocPresentation: jest.fn(),
}));

import { ForbiddenException, NotFoundException } from '@nestjs/common';
import * as jose from 'jose';
import { Oid4vpService } from './oid4vp.service';
import { MemoryStoreService } from '../session/memory-store.service';
import { DcqlService } from './dcql.service';
import { PexService } from './pex.service';
import { buildSessionTranscript, verifyMdocPresentation } from './mdoc-presentation.util';

// Focused on the request-object builder (createRequest/getRequestObject) —
// the three client_id/signing shapes described in the plan: signed
// (draft-23 JAR, did: client_id), unsigned (draft-23, redirect_uri: prefix,
// no client_id_scheme field), and legacy (pre-draft-22, bare client_id +
// separate client_id_scheme, unsigned). submitResponse's verification chain
// is covered by the demo e2e scripts, not unit tests, since it depends on
// real VC/mdoc fixtures.
describe('Oid4vpService request-object modes', () => {
  const ORIGINAL_ENV = process.env;
  let signJwt: jest.Mock;
  let identity: any;
  let credentials: any;
  let tokens: any;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.PUBLIC_URL = 'https://verifier.example';
    signJwt = jest.fn().mockResolvedValue('signed.jwt.value');
    identity = { signJwt, resolveDID: jest.fn() };
    credentials = { verify: jest.fn() };
    // Real TokenService auto-provisions an issuer DID at boot when
    // ISSUER_DID is unset (see token.service.ts onModuleInit) and
    // Oid4vpService falls back to it for signing — default to "none
    // available" here; the no-VERIFIER_DID test relies on that.
    tokens = { getIssuerDid: jest.fn().mockReturnValue(undefined) };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function makeService() {
    return new Oid4vpService(
      new MemoryStoreService() as any,
      identity,
      credentials,
      tokens,
      new DcqlService(),
      new PexService(),
    );
  }

  const dcqlQuery = { credentials: [{ id: 'c', meta: { type_values: [['X']] }, claims: [] }] };
  const presentationDefinition = { input_descriptors: [{ id: 'c', constraints: { fields: [] } }] };

  it('signed mode (default): did: client_id, calls identity.signJwt, serves a JWS', async () => {
    process.env.VERIFIER_DID = 'did:web:verifier.example';
    const service = makeService();

    const created = await service.createRequest({ dcql_query: dcqlQuery });
    expect(created.qr_data).toContain(encodeURIComponent('did:web:verifier.example'));

    expect(signJwt).toHaveBeenCalledTimes(1);
    const [signedDid, payload] = signJwt.mock.calls[0];
    expect(signedDid).toBe('did:web:verifier.example');
    expect(payload.client_id).toBe('did:web:verifier.example');
    expect(payload.iss).toBe(payload.client_id);
    expect(payload).not.toHaveProperty('client_id_scheme');

    const id = created.request_uri.split('/').pop() as string;
    const obj = await service.getRequestObject(id);
    expect(obj.contentType).toBe('application/oauth-authz-req+jwt');
    expect(obj.body).toBe('signed.jwt.value');
  });

  it('unsigned draft-23 mode ({signed:false}): redirect_uri: prefix, no signing, plain JSON', async () => {
    const service = makeService();
    const created = await service.createRequest({ dcql_query: dcqlQuery, signed: false });

    expect(signJwt).not.toHaveBeenCalled();
    const id = created.request_uri.split('/').pop() as string;
    const obj = await service.getRequestObject(id);
    expect(obj.contentType).toBe('application/json');
    expect(obj.body.client_id).toBe('redirect_uri:https://verifier.example/vp/response');
    expect(obj.body).not.toHaveProperty('client_id_scheme');
  });

  it('legacy mode (OID4VP_LEGACY_CLIENT_ID_SCHEME=true): bare client_id + client_id_scheme, unsigned', async () => {
    process.env.OID4VP_LEGACY_CLIENT_ID_SCHEME = 'true';
    const service = makeService();
    const created = await service.createRequest({ dcql_query: dcqlQuery });

    expect(signJwt).not.toHaveBeenCalled();
    const id = created.request_uri.split('/').pop() as string;
    const obj = await service.getRequestObject(id);
    expect(obj.contentType).toBe('application/json');
    expect(obj.body.client_id).toBe('https://verifier.example/vp/response');
    expect(obj.body.client_id_scheme).toBe('redirect_uri');
  });

  it('signed mode falls back to the auto-provisioned issuer DID ONLY when it is did:web (externally resolvable)', async () => {
    delete process.env.VERIFIER_DID;
    delete process.env.ISSUER_DID;
    tokens.getIssuerDid.mockReturnValue('did:web:issuer.example');
    const service = makeService();

    await service.createRequest({ dcql_query: dcqlQuery });
    const [signedDid, payload] = signJwt.mock.calls[0];
    expect(signedDid).toBe('did:web:issuer.example');
    expect(payload.client_id).toBe('did:web:issuer.example');
  });

  it('signed mode does NOT fall back to a did:rcw auto-provisioned issuer DID (no wallet can resolve it) and throws instead', async () => {
    delete process.env.VERIFIER_DID;
    delete process.env.ISSUER_DID;
    // This is exactly the shape token.service.ts auto-provisions when
    // ISSUER_DID is unset — confirmed live to break every presentation,
    // since the wallet has no way to resolve a did:rcw verifier identity.
    tokens.getIssuerDid.mockReturnValue('did:rcw:auto123');
    const service = makeService();
    await expect(service.createRequest({ dcql_query: dcqlQuery })).rejects.toThrow(
      /VERIFIER_DID/,
    );
    expect(signJwt).not.toHaveBeenCalled();
  });

  // Regression: caught on the real VM, whose ISSUER_DID is a did:rcw. An
  // earlier version applied the did:web guard only to the auto-provisioned
  // DID while letting an ISSUER_DID-derived one through, which would have
  // signed with an unresolvable DID and broken every deployed presentation.
  it('signed mode does NOT use a did:rcw ISSUER_DID for signing', async () => {
    delete process.env.VERIFIER_DID;
    process.env.ISSUER_DID = 'did:rcw:5e36982c-e15e-4a75-9f17-7efb77ffb470';
    tokens.getIssuerDid.mockReturnValue('did:rcw:5e36982c-e15e-4a75-9f17-7efb77ffb470');
    const service = makeService();
    await expect(service.createRequest({ dcql_query: dcqlQuery })).rejects.toThrow(
      /externally-resolvable verifier DID/,
    );
    expect(signJwt).not.toHaveBeenCalled();
  });

  it('signed mode DOES use an explicitly configured VERIFIER_DID even if it is not did:web', async () => {
    process.env.VERIFIER_DID = 'did:key:zExplicitOperatorChoice';
    const service = makeService();
    await service.createRequest({ dcql_query: dcqlQuery });
    expect(signJwt.mock.calls[0][0]).toBe('did:key:zExplicitOperatorChoice');
  });

  it('accepts presentation_definition and embeds it (not dcql_query) in the request object', async () => {
    const service = makeService();
    const created = await service.createRequest({
      presentation_definition: presentationDefinition,
      signed: false,
    });
    const id = created.request_uri.split('/').pop() as string;
    const obj = await service.getRequestObject(id);
    expect(obj.body.presentation_definition).toEqual(presentationDefinition);
    expect(obj.body).not.toHaveProperty('dcql_query');
  });

  it('rejects when both dcql_query and presentation_definition are supplied', async () => {
    const service = makeService();
    await expect(
      service.createRequest({ dcql_query: dcqlQuery, presentation_definition: presentationDefinition }),
    ).rejects.toThrow(/exactly one of/);
  });

  it('rejects when neither dcql_query nor presentation_definition is supplied', async () => {
    const service = makeService();
    await expect(service.createRequest({})).rejects.toThrow(/exactly one of/);
  });

  it('signed mode with no VERIFIER_DID/ISSUER_DID/auto-provisioned DID at all throws instead of silently downgrading', async () => {
    delete process.env.VERIFIER_DID;
    delete process.env.ISSUER_DID;
    const service = makeService();
    await expect(service.createRequest({ dcql_query: dcqlQuery })).rejects.toThrow(
      /VERIFIER_DID/,
    );
    expect(signJwt).not.toHaveBeenCalled();
  });
});

function fakeJwt(payload: any, header: any = { alg: 'ES256' }): string {
  const h = Buffer.from(JSON.stringify(header)).toString('base64url');
  const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${h}.${p}.sig`;
}

describe('Oid4vpService — submitResponse', () => {
  const ORIGINAL_ENV = process.env;
  const responseUri = 'https://verifier.example/vp/response';
  const clientId = `redirect_uri:${responseUri}`;
  let store: MemoryStoreService;
  let identity: any;
  let credentials: any;
  let tokens: any;
  let dcql: any;
  let pex: any;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.PUBLIC_URL = 'https://verifier.example';
    store = new MemoryStoreService();
    identity = {
      signJwt: jest.fn(),
      resolveDID: jest.fn(),
      verifyMdocIssuer: jest.fn().mockResolvedValue({ verified: true, issuer: 'did:rcw:issuer-1' }),
    };
    credentials = { verify: jest.fn() };
    tokens = { getIssuerDid: jest.fn().mockReturnValue(undefined) };
    dcql = { evaluate: jest.fn() };
    pex = { evaluate: jest.fn() };
    (buildSessionTranscript as jest.Mock).mockReset();
    (verifyMdocPresentation as jest.Mock).mockReset();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function makeService() {
    return new Oid4vpService(store as any, identity, credentials, tokens, dcql, pex);
  }

  async function seedTxn(overrides: any = {}) {
    const state = overrides.state || 'state-1';
    const id = overrides.id || 'txn-1';
    const txn = {
      queryMode: 'dcql',
      dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] },
      nonce: 'nonce-1',
      state,
      status: 'pending',
      requestMode: 'unsigned',
      clientId,
      responseUri,
      requestObject: { client_id: clientId, response_uri: responseUri },
      ...overrides,
    };
    await store.set(`oid4vp:txn:${id}`, txn, 60);
    await store.set(`oid4vp:state:${state}`, { id }, 60);
    return { id, state, key: `oid4vp:txn:${id}` };
  }

  async function expectForbidden(promise: Promise<any>, substring: string) {
    try {
      await promise;
      throw new Error('expected submitResponse to reject');
    } catch (e: any) {
      expect(e).toBeInstanceOf(ForbiddenException);
      expect(e.getResponse().error).toContain(substring);
    }
  }

  describe('top-level guards', () => {
    it('rejects when state is missing', async () => {
      const service = makeService();
      await expect(service.submitResponse({})).rejects.toThrow('missing state');
    });

    it('rejects an unknown/expired state', async () => {
      const service = makeService();
      await expect(service.submitResponse({ state: 'nope' })).rejects.toThrow(
        'unknown or expired state',
      );
    });

    it('rejects a transaction that is not pending', async () => {
      const service = makeService();
      const { state } = await seedTxn({ status: 'verified' });
      await expect(service.submitResponse({ state })).rejects.toThrow('transaction not pending');
    });

    it('rejects when the stored client_id does not match the unsigned redirect_uri invariant', async () => {
      const service = makeService();
      const { state } = await seedTxn({ clientId: 'redirect_uri:https://evil.example' });
      await expect(service.submitResponse({ state, vp_token: '{}' })).rejects.toThrow(
        'client_id/response_uri invariant violated',
      );
    });

    it('rejects a legacy-mode transaction whose client_id is not the bare response_uri', async () => {
      const service = makeService();
      const { state } = await seedTxn({ requestMode: 'legacy', clientId: 'https://wrong.example' });
      await expect(service.submitResponse({ state, vp_token: '{}' })).rejects.toThrow(
        'client_id/response_uri invariant violated',
      );
    });

    it('rejects when vp_token is missing', async () => {
      const service = makeService();
      const { state } = await seedTxn();
      await expectForbidden(service.submitResponse({ state }), 'missing vp_token');
    });
  });

  describe('DCQL branch', () => {
    it('happy path: ldp_vc VP object with an embedded credential', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] },
      });
      const vp = {
        type: ['VerifiablePresentation'],
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', type: 'Ed25519Signature2020', proofPurpose: 'authentication', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [
          { type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1', name: 'Alice' } },
        ],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: { c: { name: 'Alice' } } });

      const result = await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      expect(credentials.verify).toHaveBeenCalledWith(vp, { challenge: 'nonce-1', domain: clientId });

      const stored = await store.get<any>(key);
      expect(stored.status).toBe('verified');
      expect(stored.result.checks).toMatchObject({
        nonce: 'OK',
        audience: 'OK',
        holderSignature: 'OK',
        credentialSignatures: 'OK',
        holderBinding: 'OK',
        revocation: 'OK',
        dcql: 'OK',
      });
    });

    it('reports revocation NOT_CHECKED (not OK) when the policy accepted an unchecked status', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] },
      });
      const vp = {
        type: ['VerifiablePresentation'],
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', type: 'Ed25519Signature2020', proofPurpose: 'authentication', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [
          { type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1', name: 'Alice' } },
        ],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'NOT_CHECKED', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: { c: { name: 'Alice' } } });

      const result = await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      expect(credentials.verify).toHaveBeenCalledWith(vp, { challenge: 'nonce-1', domain: clientId });

      const stored = await store.get<any>(key);
      expect(stored.status).toBe('verified');
      expect(stored.result.checks).toMatchObject({
        nonce: 'OK',
        audience: 'OK',
        holderSignature: 'OK',
        credentialSignatures: 'OK',
        holderBinding: 'OK',
        revocation: 'NOT_CHECKED',
        dcql: 'OK',
      });
    });

    it('rejects when vp_token is not a DCQL-keyed object', async () => {
      const service = makeService();
      const { state } = await seedTxn();
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify(['bare-array']) }),
        'vp_token must be a DCQL-keyed object',
      );
    });

    it('rejects when a query id has no submitted presentation', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({}) }),
        "no presentation submitted for query 'c'",
      );
    });

    it('rejects when dcql.evaluate reports not satisfied', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: false, reason: 'missing claim x' });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'DCQL not satisfied: missing claim x',
      );
    });

    it('rejects when the embedded VC signature is invalid', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      // First call = the VP's own proof (must pass to reach the embedded-VC loop); second = the embedded VC.
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } })
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'embedded VC signature invalid',
      );
    });

    it('rejects when the embedded VC is revoked', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } })
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'NOK', statusPolicy: 'NOK' }], statusCheck: { result: 'FAILED', accepted: false, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'embedded VC revoked',
      );
    });

    it('rejects when the embedded VC status was NOT_CHECKED and the policy does not accept it', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } })
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', statusPolicy: 'NOK' }], statusCheck: { result: 'NOT_CHECKED', accepted: false, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'embedded VC status could not be verified',
      );
    });

    describe('a credentials-service from before statusCheck existed (v2.1.1, or during a rolling upgrade)', () => {
      // real responses captured from the v2.1.1 service
      const v211 = JSON.parse(readFileSync(join(__dirname, 'fixtures/credentials-service-v2.1.1-verify.json'), 'utf8'));
      const run = async (reply: any) => {
        const service = makeService();
        const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
        const vp = {
          holder: 'did:rcw:holder-1',
          proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
          verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
        };
        credentials.verify.mockResolvedValue(reply);
        dcql.evaluate.mockReturnValue({ satisfied: true, matched: { c: {} } });
        return { service, state, key, vp };
      };

      it('rejects a revoked credential, using the old revoked flag', async () => {
        const { service, state, vp } = await run(v211.revokedWithStatusEntry);
        await expectForbidden(service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }), 'embedded VC revoked');
      });

      it('accepts a credential the old service reports as not revoked, and reports revocation OK', async () => {
        const { service, state, key, vp } = await run(v211.validWithStatusEntry);
        await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
        expect((await store.get<any>(key)).result.checks.revocation).toBe('OK');
      });

      it('accepts a credential with no status entry (no revoked flag), but reports NOT_CHECKED, never OK', async () => {
        const { service, state, key, vp } = await run(v211.noStatusEntry);
        await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
        expect((await store.get<any>(key)).result.checks.revocation).toBe('NOT_CHECKED');
      });

      it('still rejects a bad signature', async () => {
        const { service, state, vp } = await run({ checks: [{ ...v211.validWithStatusEntry.checks[0], proof: 'NOK' }] });
        await expect(service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) })).rejects.toBeDefined();
      });
    });

    it('rejects on holder-binding mismatch (subject id differs from the VP holder)', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:someone-else' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'holder binding failed',
      );
    });

    it('rejects a VP whose proof key belongs to a DID other than the claimed holder', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:attacker#key-1', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'holder does not match the presentation proof verificationMethod',
      );
      expect(credentials.verify).not.toHaveBeenCalled();
    });

    it('rejects a VP whose proof names no verificationMethod', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'holder does not match the presentation proof verificationMethod',
      );
    });

    it('accepts a proof verificationMethod given as an object with an id', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: { id: 'did:rcw:holder-1#key-1' }, challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: { c: {} } });
      const result = await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
    });

    it('rejects on a VP proof nonce mismatch', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { challenge: 'wrong-nonce' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'nonce mismatch',
      );
    });

    it('rejects on a VP proof domain mismatch', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { domain: 'https://someone-else.example' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'audience mismatch',
      );
    });

    it('rejects a VP with no embedded verifiable credentials', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = { holder: 'did:rcw:holder-1', proof: { verificationMethod: 'did:rcw:holder-1#key-1' }, verifiableCredential: [] };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }),
        'no verifiable credentials in VP',
      );
    });
  });

  describe('DCQL branch — real JWT-VP crypto (jwt_vc_json, did:jwk holder)', () => {
    async function makeHolder() {
      const { publicKey, privateKey } = await jose.generateKeyPair('ES256', { extractable: true });
      const publicJwk = await jose.exportJWK(publicKey);
      const holderDid = `did:jwk:${Buffer.from(JSON.stringify(publicJwk)).toString('base64url')}`;
      return { privateKey, holderDid };
    }

    it('verifies a real signed JWT-VP bound via a did:jwk kid', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] },
      });
      const { privateKey, holderDid } = await makeHolder();
      const vpJwt = await new jose.SignJWT({
        nonce: 'nonce-1',
        aud: clientId,
        vp: {
          verifiableCredential: [
            { type: ['VerifiableCredential'], credentialSubject: { id: holderDid, name: 'Alice' } },
          ],
        },
      })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);

      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });

      const result = await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vpJwt] }) });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      const stored = await store.get<any>(key);
      expect(stored.result.holderDid).toBe(holderDid);
      expect(stored.result.checks).toMatchObject({
        holderSignature: 'OK',
        nonce: 'OK',
        audience: 'OK',
      });
    });

    it('rejects a tampered JWT-VP signature', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] },
      });
      const { privateKey, holderDid } = await makeHolder();
      const vpJwt = await new jose.SignJWT({
        nonce: 'nonce-1',
        aud: clientId,
        vp: { verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: holderDid } }] },
      })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);
      const [h, p, sig] = vpJwt.split('.');
      const sigBytes = Buffer.from(sig, 'base64url');
      sigBytes[Math.floor(sigBytes.length / 2)] ^= 0xff;
      const tampered = `${h}.${p}.${sigBytes.toString('base64url')}`;

      await expect(service.submitResponse({ state, vp_token: JSON.stringify({ c: [tampered] }) })).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      // legacy text keeps jose's error name; the stable code is added next to it
      const stored = await store.get<any>(key);
      expect(stored.result.error).toContain('JWSSignatureVerificationFailed');
      expect(stored.result.errorCode).toBe('HOLDER_BINDING_FAILED');
    });

    it('rejects a JWT-VP with the wrong nonce', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] },
      });
      const { privateKey, holderDid } = await makeHolder();
      const vpJwt = await new jose.SignJWT({
        nonce: 'wrong-nonce',
        aud: clientId,
        vp: { verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: holderDid } }] },
      })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);

      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vpJwt] }) }),
        'nonce mismatch',
      );
    });

    it('rejects a JWT-VP with the wrong audience', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] },
      });
      const { privateKey, holderDid } = await makeHolder();
      const vpJwt = await new jose.SignJWT({
        nonce: 'nonce-1',
        aud: 'redirect_uri:https://someone-else.example',
        vp: { verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: holderDid } }] },
      })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);

      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vpJwt] }) }),
        'audience mismatch',
      );
    });

    it('rejects when the embedded VC holder-binding subject differs from the JWT-VP signer', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] },
      });
      const { privateKey, holderDid } = await makeHolder();
      const vpJwt = await new jose.SignJWT({
        nonce: 'nonce-1',
        aud: clientId,
        vp: {
          verifiableCredential: [
            { type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:someone-else' } },
          ],
        },
      })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });

      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vpJwt] }) }),
        'holder binding failed',
      );
    });
  });

  describe('SD-JWT+KB branch (vc+sd-jwt)', () => {
    it('happy path delegates the whole check to credentials.verify', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] },
      });
      const sdJwt = `${fakeJwt({ vct: 'TestVct', sub: 'did:rcw:holder-1' })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });

      const result = await service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      expect(credentials.verify).toHaveBeenCalledWith(sdJwt, { challenge: 'nonce-1', domain: clientId });
      const stored = await store.get<any>(key);
      expect(stored.result.holderDid).toBe('did:rcw:holder-1');
    });

    it('rejects when the SD-JWT+KB proof/nonce/audience check fails', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] },
      });
      const sdJwt = `${fakeJwt({ vct: 'TestVct' })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'NOK' }] });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) }),
        'SD-JWT+KB presentation invalid',
      );
    });

    it('rejects when the embedded VC is revoked', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] },
      });
      const sdJwt = `${fakeJwt({ vct: 'TestVct' })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'NOK', statusPolicy: 'NOK' }], statusCheck: { result: 'FAILED', accepted: false, details: [] } });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) }),
        'embedded VC revoked',
      );
    });
  });

  describe('wallet error responses', () => {
    // OpenID4VP lets the wallet answer with an error (e.g. the holder declined)
    // instead of a vp_token. That is a valid response to record as such, not a
    // malformed presentation ("missing vp_token").
    it('records access_denied as the wallet declining, and acknowledges it', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const res = await service.submitResponse({ state, error: 'access_denied', error_description: 'The holder declined' });
      expect(res).toEqual({ redirect_uri: null, status: 'ok' });
      const stored = await store.get<any>(key);
      expect(stored.status).toBe('failed');
      expect(stored.result.verified).toBe(false);
      expect(stored.result.walletError).toBe('access_denied');
      expect(stored.result.error).toBe('access_denied: The holder declined');
    });

    it('does not store an error code that is not an OAuth error token', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      await service.submitResponse({ state, error: '<img src=x>', error_description: 'x'.repeat(500) });
      const stored = await store.get<any>(key);
      expect(stored.result.walletError).toBe('invalid_wallet_error');
      expect(stored.result.error.length).toBeLessThanOrEqual(260);
    });

    it('a second answer after the error is refused (single use)', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      await service.submitResponse({ state, error: 'access_denied' });
      await expect(service.submitResponse({ state, vp_token: '{}' })).rejects.toThrow('transaction not pending');
    });
  });

  describe('expired credentials', () => {
    // A credential past its expirationDate (e.g. issued to a minor, now past the
    // birthday that changed the answer) must not be accepted, and the result has
    // to say so as its own check rather than as a signature failure.
    it('SD-JWT: rejected as expired, reported as the expiry check', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const sdJwt = `${fakeJwt({ vct: 'TestVct' })}~`;
      // Expiry is reported as such even when the verification library also
      // failed the proof because of it.
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'NOK', revoked: 'OK', expired: 'NOK' }] });
      await expectForbidden(service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) }), 'embedded VC expired');
      const stored = await store.get<any>(key);
      expect(stored.result.checks.expiry).toBe('NOK');
    });

    it('SD-JWT: a valid credential passes the expiry check', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const sdJwt = `${fakeJwt({ vct: 'TestVct', sub: 'did:rcw:holder-1' })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', expired: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) });
      const stored = await store.get<any>(key);
      expect(stored.result.checks.expiry).toBe('OK');
    });

    it('ldp_vc (PEX): an expired embedded credential is rejected', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        queryMode: 'pex',
        dcqlQuery: undefined,
        presentationDefinition: { input_descriptors: [{ id: 'd1', constraints: { fields: [] } }] },
      });
      const vp = {
        type: ['VerifiablePresentation'],
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] }) // the VP's own proof
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK', revoked: 'OK', expired: 'NOK' }] }); // the credential: the VC library also fails the proof of an expired ldp_vc
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: vp,
          presentation_submission: { descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$' }] },
        }),
        'embedded VC expired',
      );
      const stored = await store.get<any>(key);
      expect(stored.result.checks.expiry).toBe('NOK');
    });
  });

  describe('mso_mdoc branch', () => {
    it('happy path delegates to buildSessionTranscript/verifyMdocPresentation', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] },
      });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: true,
        documents: [{ docType: 'org.iso.18013.5.1.mDL', claims: { 'org.iso.18013.5.1': { given_name: 'Alice' } }, issuerCertificate: 'Y2VydA==' }],
      });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });

      const result = await service.submitResponse({
        state,
        vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }),
        mdoc_generated_nonce: 'mgn-1',
      });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      expect(buildSessionTranscript).toHaveBeenCalledWith('mgn-1', clientId, responseUri, 'nonce-1');
      expect(identity.verifyMdocIssuer).toHaveBeenCalledWith('Y2VydA==');
      const stored = await store.get<any>(key);
      expect(stored.result.checks).toMatchObject({ holderBinding: 'OK', credentialSignatures: 'OK' });
      expect(stored.result.credentials[0].issuer).toBe('did:rcw:issuer-1');
    });

    it('rejects an mdoc whose issuer certificate is not bound to a DID', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: true,
        documents: [{ docType: 'org.iso.18013.5.1.mDL', claims: {}, issuerCertificate: 'c2VsZi1zaWduZWQ=' }],
      });
      identity.verifyMdocIssuer.mockResolvedValue({ verified: false, error: "key is not a key of DID 'did:rcw:gov'" });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }), mdoc_generated_nonce: 'mgn-1' }),
        'mdoc issuer not trusted',
      );
    });

    it('rejects an mdoc document that carries no issuer certificate', async () => {
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: true,
        documents: [{ docType: 'org.iso.18013.5.1.mDL', claims: {} }],
      });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }), mdoc_generated_nonce: 'mgn-1' }),
        'mdoc has no issuer certificate',
      );
      expect(identity.verifyMdocIssuer).not.toHaveBeenCalled();
    });

    it('rejects when mdoc_generated_nonce is missing', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] },
      });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }) }),
        'missing mdoc_generated_nonce',
      );
    });

    it('rejects when verifyMdocPresentation reports not verified', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] },
      });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: false,
        documents: [],
        error: 'issuer signature invalid',
      });
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }),
          mdoc_generated_nonce: 'mgn-1',
        }),
        'mdoc presentation invalid: issuer signature invalid',
      );
    });

    it('rejects when the mdoc DeviceResponse has no documents', async () => {
      const service = makeService();
      const { state } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] },
      });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({ verified: true, documents: [] });
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }),
          mdoc_generated_nonce: 'mgn-1',
        }),
        'no documents in mdoc presentation',
      );
    });
  });

  describe('PEX branch', () => {
    function pexTxn(overrides: any = {}) {
      return seedTxn({
        queryMode: 'pex',
        dcqlQuery: undefined,
        presentationDefinition: { input_descriptors: [{ id: 'd1', constraints: { fields: [] } }] },
        ...overrides,
      });
    }

    it('happy path: single ldp_vc descriptor, satisfied', async () => {
      const service = makeService();
      const { state, key } = await pexTxn();
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

      const result = await service.submitResponse({
        state,
        vp_token: vp,
        presentation_submission: { descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$' }] },
      });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
      expect(pex.evaluate).toHaveBeenCalled();
      const stored = await store.get<any>(key);
      expect(stored.result.checks.pex).toBe('OK');
    });

    // Inji's shape: a Data Integrity VP (JsonWebSignature2020, detached JWS) around
    // an Ed25519Signature2020 credential.
    function injiVp(vcProof: any = { type: 'Ed25519Signature2020', proofValue: 'z...' }) {
      const header = Buffer.from(JSON.stringify({ alg: 'ES256', b64: false, crit: ['b64'] })).toString('base64url');
      return {
        type: ['VerifiablePresentation'],
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', type: 'JsonWebSignature2020', challenge: 'nonce-1', domain: clientId, jws: `${header}..sig` },
        verifiableCredential: [
          {
            type: ['VerifiableCredential', 'AgeVerificationCredential'],
            issuer: 'did:web:issuer.example',
            credentialSubject: { id: 'did:rcw:holder-1', ageOver18: true },
            proof: vcProof,
          },
        ],
      };
    }
    const submit = (service: any, state: string, vp: any) =>
      service.submitResponse({
        state,
        vp_token: vp,
        presentation_submission: { descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$' }] },
      });

    it('hands PEX the whole ldp credential, so $.type and $.issuer can be matched', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

      await submit(service, state, injiVp());
      const presented = pex.evaluate.mock.calls[0][1];
      expect(presented[0].credential.issuer).toBe('did:web:issuer.example');
      expect(presented[0].credential.type).toContain('AgeVerificationCredential');
    });

    it('reports algs for an ldp_vc presentation: the VP JWS alg and the credential suite', async () => {
      const service = makeService();
      const { state, key } = await pexTxn();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

      await submit(service, state, injiVp());
      const stored = await store.get<any>(key);
      expect(stored.result.algs).toEqual(['ES256', 'EdDSA']);
    });

    it('reports the algorithm named by a Data Integrity cryptosuite', async () => {
      const service = makeService();
      const { state, key } = await pexTxn();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

      await submit(service, state, injiVp({ type: 'DataIntegrityProof', cryptosuite: 'eddsa-rdfc-2022', proofValue: 'z...' }));
      const stored = await store.get<any>(key);
      expect(stored.result.algs).toEqual(['ES256', 'EdDSA']);
    });

    it.each([[64, ['ES256']], [96, ['ES256', 'ES384']], [10, ['ES256', 'ecdsa-rdfc-2019']]])(
      'reports an ecdsa-rdfc-2019 proof with a %i-byte signature as %j',
      async (bytes: number, algs: string[]) => {
        const service = makeService();
        const { state, key } = await pexTxn();
        credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
        pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

        const proofValue = `z${bs58.encode(Buffer.alloc(bytes, 1))}`;
        await submit(service, state, injiVp({ type: 'DataIntegrityProof', cryptosuite: 'ecdsa-rdfc-2019', proofValue }));
        const stored = await store.get<any>(key);
        expect(stored.result.algs).toEqual(algs); // the presentation itself is ES256
      },
    );

    it('reports an unrecognised credential proof suite as itself, so an allowlist refuses it', async () => {
      const service = makeService();
      const { state, key } = await pexTxn();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: { d1: {} } });

      await submit(service, state, injiVp({ type: 'BbsBlsSignature2020' }));
      const stored = await store.get<any>(key);
      // Never silently dropped: dropping it would leave only the VP's ES256 and
      // let an unapproved credential signature through a relying party's allowlist.
      expect(stored.result.algs).toEqual(['ES256', 'BbsBlsSignature2020']);
    });

    it('accepts a JSON-string presentation_submission (form-encoded shape)', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: true, matched: {} });

      const result = await service.submitResponse({
        state,
        vp_token: vp,
        presentation_submission: JSON.stringify({ descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$' }] }),
      });
      expect(result).toEqual({ redirect_uri: null, status: 'ok' });
    });

    it('rejects an invalid presentation_submission (not JSON)', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      await expectForbidden(
        service.submitResponse({ state, vp_token: {}, presentation_submission: '{not json' }),
        'presentation_submission is not valid JSON',
      );
    });

    it('rejects a missing/malformed presentation_submission', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      await expectForbidden(
        service.submitResponse({ state, vp_token: {} }),
        'missing or invalid presentation_submission',
      );
    });

    it("rejects an unknown descriptor id in the submission", async () => {
      const service = makeService();
      const { state } = await pexTxn();
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: {},
          presentation_submission: { descriptor_map: [{ id: 'not-a-real-descriptor', format: 'ldp_vc', path: '$' }] },
        }),
        "unknown descriptor id 'not-a-real-descriptor'",
      );
    });

    it('rejects when the descriptor_map path does not resolve', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: {},
          presentation_submission: { descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$[3]' }] },
        }),
        "presentation_submission path '$[3]' did not resolve",
      );
    });

    it('rejects when pex.evaluate reports not satisfied', async () => {
      const service = makeService();
      const { state } = await pexTxn();
      const vp = {
        holder: 'did:rcw:holder-1',
        proof: { verificationMethod: 'did:rcw:holder-1#key-1' },
        verifiableCredential: [{ type: ['VerifiableCredential'], credentialSubject: { id: 'did:rcw:holder-1' } }],
      };
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', statusPolicy: 'OK' }], statusCheck: { result: 'OK', accepted: true, details: [] } });
      pex.evaluate.mockReturnValue({ satisfied: false, reason: 'input_descriptor d1 not matched' });
      await expectForbidden(
        service.submitResponse({
          state,
          vp_token: vp,
          presentation_submission: { descriptor_map: [{ id: 'd1', format: 'ldp_vc', path: '$' }] },
        }),
        'PEX not satisfied: input_descriptor d1 not matched',
      );
    });
  });

  describe('private helpers', () => {
    function helperService() {
      return makeService() as any;
    }

    describe('resolveTopLevelPath', () => {
      it('$ resolves the first element', () => {
        const s = helperService();
        expect(s.resolveTopLevelPath(['a', 'b'], '$')).toBe('a');
      });

      it('$[n] resolves the nth element', () => {
        const s = helperService();
        expect(s.resolveTopLevelPath(['a', 'b', 'c'], '$[2]')).toBe('c');
      });

      it('throws for an unsupported path shape', () => {
        const s = helperService();
        expect(() => s.resolveTopLevelPath(['a'], '$.foo')).toThrow('unsupported presentation_submission path');
      });
    });

    describe('decodeForTraversal', () => {
      it('decodes a compact JWT to its vp claim', () => {
        const s = helperService();
        const jwt = fakeJwt({ vp: { foo: 'bar' } });
        expect(s.decodeForTraversal(jwt)).toEqual({ foo: 'bar' });
      });

      it('falls back to the whole claims object when there is no vp claim', () => {
        const s = helperService();
        const jwt = fakeJwt({ foo: 'bar' });
        expect(s.decodeForTraversal(jwt)).toEqual({ foo: 'bar' });
      });

      it('returns a non-string entry unchanged', () => {
        const s = helperService();
        const obj = { foo: 'bar' };
        expect(s.decodeForTraversal(obj)).toBe(obj);
      });
    });

    describe('normalizePexVpToken', () => {
      it('wraps a single object in an array', () => {
        const s = helperService();
        const obj = { a: 1 };
        expect(s.normalizePexVpToken(obj)).toEqual([obj]);
      });

      it('passes an array through unchanged', () => {
        const s = helperService();
        expect(s.normalizePexVpToken([1, 2])).toEqual([1, 2]);
      });

      it('parses a JSON-array string', () => {
        const s = helperService();
        expect(s.normalizePexVpToken('[1,2]')).toEqual([1, 2]);
      });

      it('treats a non-JSON string as a bare compact presentation', () => {
        const s = helperService();
        const raw = 'header.payload.signature';
        expect(s.normalizePexVpToken(raw)).toEqual([raw]);
      });
    });

    describe('resolveDescriptorMapEntry', () => {
      it('resolves a simple $ path with no nesting', () => {
        const s = helperService();
        expect(s.resolveDescriptorMapEntry(['presentation-1'], { id: 'd1', format: 'ldp_vc', path: '$' })).toEqual({
          value: 'presentation-1',
          format: 'ldp_vc',
        });
      });

      it('renames ldp_vp to ldp_vc and skips nesting entirely, even if path_nested is present', () => {
        const s = helperService();
        const result = s.resolveDescriptorMapEntry(['vp-1'], {
          id: 'd1',
          format: 'ldp_vp',
          path: '$',
          path_nested: { path: '$.credentialSubject' },
        });
        expect(result).toEqual({ value: 'vp-1', format: 'ldp_vc' });
      });

      it('walks a path_nested chain against a decoded JWT-VP', () => {
        const s = helperService();
        const jwt = fakeJwt({ vp: { verifiableCredential: ['vc-payload'] } });
        const result = s.resolveDescriptorMapEntry([jwt], {
          id: 'd1',
          format: 'jwt_vp',
          path: '$',
          path_nested: { path: '$.verifiableCredential[0]', format: 'jwt_vc_json' },
        });
        expect(result).toEqual({ value: 'vc-payload', format: 'jwt_vc_json' });
      });

      it('path_nested on a non-VP-wrapping format carries the UNSUPPORTED_FORMAT code', () => {
        const service: any = makeService();
        try {
          service.resolveDescriptorMapEntry(['x'], { id: 'd', path: '$', format: 'mso_mdoc', path_nested: { path: '$.a' } });
          throw new Error('expected throw');
        } catch (e: any) {
          expect(e.code).toBe('UNSUPPORTED_FORMAT');
        }
      });

      it('throws when path_nested is used with mso_mdoc', () => {
        const s = helperService();
        expect(() =>
          s.resolveDescriptorMapEntry(['mdoc-1'], {
            id: 'd1',
            format: 'mso_mdoc',
            path: '$',
            path_nested: { path: '$.x' },
          }),
        ).toThrow("path_nested is not supported for format 'mso_mdoc'");
      });

      it('throws when path_nested is used with vc+sd-jwt', () => {
        const s = helperService();
        expect(() =>
          s.resolveDescriptorMapEntry(['sdjwt-1'], {
            id: 'd1',
            format: 'vc+sd-jwt',
            path: '$',
            path_nested: { path: '$.x' },
          }),
        ).toThrow("path_nested is not supported for format 'vc+sd-jwt'");
      });

      it('throws when the top-level path does not resolve', () => {
        const s = helperService();
        expect(() => s.resolveDescriptorMapEntry([], { id: 'd1', format: 'ldp_vc', path: '$' })).toThrow(
          "presentation_submission path '$' did not resolve",
        );
      });

      it('throws when a nested path does not resolve', () => {
        const s = helperService();
        const jwt = fakeJwt({ vp: {} });
        expect(() =>
          s.resolveDescriptorMapEntry([jwt], {
            id: 'd1',
            format: 'jwt_vp',
            path: '$',
            path_nested: { path: '$.missing' },
          }),
        ).toThrow("presentation_submission path_nested '$.missing' did not resolve");
      });
    });
  });

  describe('credential validity (credentials-service expired / validFrom verdicts)', () => {
    const holder = 'did:rcw:holder-1';
    const iso = (offsetSeconds: number) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

    async function submitLdp(verdict: Record<string, string>, vcDates: Record<string, string> = {}) {
      const service = makeService();
      const { state, key } = await seedTxn({
        dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] },
      });
      const vp = {
        type: ['VerifiablePresentation'],
        holder,
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', type: 'Ed25519Signature2020', proofPurpose: 'authentication', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [
          {
            type: ['VerifiableCredential', 'TestCredential'],
            issuer: 'did:web:issuer.example',
            credentialSubject: { id: holder },
            ...vcDates,
          },
        ],
      };
      credentials.verify.mockResolvedValue({
        checks: [{ proof: 'OK', revoked: 'OK', expired: 'OK', validFrom: 'OK', ...verdict }],
      });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      return { service, key, run: () => service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }) };
    }

    it('rejects an ldp_vc credentials-service reports expired', async () => {
      const { run, key } = await submitLdp({ expired: 'NOK' }, { expirationDate: iso(-3600) });
      await expectForbidden(run(), 'embedded VC expired');
      const stored = await store.get<any>(key);
      expect(stored.status).toBe('failed');
      expect(stored.result.credentials[0].checks).toEqual({ signature: 'OK', validity: 'FAILED', status: 'OK' });
    });

    it('rejects an ldp_vc credentials-service reports not yet valid', async () => {
      await expectForbidden((await submitLdp({ validFrom: 'NOK' })).run(), 'embedded VC not yet valid');
    });

    it('accepts a valid ldp_vc and reports the validity window credentials-service returned', async () => {
      const { run, key } = await submitLdp({});
      const window = { notBefore: iso(-3600), notAfter: iso(3600) };
      credentials.verify.mockResolvedValue({
        checks: [{ proof: 'OK', revoked: 'OK', expired: 'OK', validFrom: 'OK' }],
        validity: window,
      });
      await expect(run()).resolves.toEqual({ redirect_uri: null, status: 'ok' });
      const { credentials: reports } = (await store.get<any>(key)).result;
      expect(reports[0]).toMatchObject({ validFrom: window.notBefore, validUntil: window.notAfter });
    });

    it('rejects an expired / not-yet-valid SD-JWT VC', async () => {
      for (const [verdict, msg] of [
        [{ expired: 'NOK' }, 'embedded VC expired'],
        [{ validFrom: 'NOK' }, 'embedded VC not yet valid'],
      ] as const) {
        await store.del('oid4vp:txn:txn-1');
        const service = makeService();
        const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
        const sdJwt = `${fakeJwt({ vct: 'TestVct', sub: holder })}~`;
        credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', ...verdict }] });
        await expectForbidden(service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) }), msg);
      }
    });

    it('rejects an expired jwt_vc_json embedded credential', async () => {
      const { publicKey, privateKey } = await jose.generateKeyPair('ES256', { extractable: true });
      const holderDid = `did:jwk:${Buffer.from(JSON.stringify(await jose.exportJWK(publicKey))).toString('base64url')}`;
      const service = makeService();
      const { state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] } });
      const embedded = fakeJwt({
        iss: 'did:web:issuer.example',
        exp: Math.floor(Date.now() / 1000) - 3600,
        vc: { type: ['VerifiableCredential'], credentialSubject: { id: holderDid } },
      });
      const vpJwt = await new jose.SignJWT({ nonce: 'nonce-1', aud: clientId, vp: { verifiableCredential: [embedded] } })
        .setProtectedHeader({ alg: 'ES256', kid: `${holderDid}#0` })
        .sign(privateKey);
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', expired: 'NOK' }] });
      await expectForbidden(
        service.submitResponse({ state, vp_token: JSON.stringify({ c: [vpJwt] }) }),
        'embedded VC expired',
      );
    });
  });

  describe('stable errorCode (GET /vp/status) and wallet decline', () => {
    const holder = 'did:rcw:holder-1';
    const iso = (offsetSeconds: number) => new Date(Date.now() + offsetSeconds * 1000).toISOString();

    async function failed(key: string, run: () => Promise<any>) {
      await expect(run()).rejects.toBeInstanceOf(ForbiddenException);
      const stored = await store.get<any>(key);
      expect(stored.status).toBe('failed');
      expect(stored.result.verified).toBe(false);
      return stored.result;
    }

    async function ldp(vcExtra: Record<string, any> = {}, proofExtra: Record<string, any> = {}) {
      const service = makeService();
      const { state, key, id } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vp = {
        type: ['VerifiablePresentation'],
        holder,
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', type: 'Ed25519Signature2020', proofPurpose: 'authentication', challenge: 'nonce-1', domain: clientId, ...proofExtra },
        verifiableCredential: [
          { type: ['VerifiableCredential'], issuer: 'did:web:issuer.example', credentialSubject: { id: holder }, ...vcExtra },
        ],
      };
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      return { service, key, id, run: () => service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) }) };
    }

    it('wallet access_denied -> acknowledged, failed with PRESENTATION_DECLINED, nothing verified downstream', async () => {
      const service = makeService();
      const { state, key, id } = await seedTxn();
      const res = await service.submitResponse({ state, error: 'access_denied', error_description: 'user\nsaid no' });
      expect(res).toEqual({ redirect_uri: null, status: 'ok' });
      expect(credentials.verify).not.toHaveBeenCalled();

      const stored = await store.get<any>(key);
      expect(stored.status).toBe('failed');
      expect(stored.result.verified).toBe(false);
      expect(stored.result.errorCode).toBe('PRESENTATION_DECLINED');

      const status: any = await service.getStatus(id);
      expect(status).toMatchObject({ status: 'failed', verified: false, errorCode: 'PRESENTATION_DECLINED' });
    });

    it('access_denied without a description is still a decline, with no errorDetail key', async () => {
      const service = makeService();
      const { state, key } = await seedTxn();
      await service.submitResponse({ state, error: 'access_denied' });
      const result = (await store.get<any>(key)).result;
      expect(result.errorCode).toBe('PRESENTATION_DECLINED');
      expect(result).not.toHaveProperty('errorDetail');
    });

    it("the wallet's error_description is kept as a sanitised errorDetail", async () => {
      const service = makeService();
      const { state, key, id } = await seedTxn();
      await service.submitResponse({ state, error: 'access_denied', error_description: '  no\nmatching\tcredential\u0007 ' });
      expect((await store.get<any>(key)).result.errorDetail).toBe('no matching credential');
      // the legacy free-text `error` carries the sanitised text too, never the raw one
      expect((await store.get<any>(key)).result.error).toBe('access_denied: no matching credential');
      const status: any = await service.getStatus(id);
      expect(status.errorDetail).toBe('no matching credential');
    });

    it('a very long or non-string error_description is capped or ignored', async () => {
      const service = makeService();
      const long = await seedTxn();
      await service.submitResponse({ state: long.state, error: 'access_denied', error_description: 'x'.repeat(5000) });
      expect((await store.get<any>(long.key)).result.errorDetail).toHaveLength(200);
      const odd = await seedTxn();
      await service.submitResponse({ state: odd.state, error: 'access_denied', error_description: { evil: true } as any });
      expect((await store.get<any>(odd.key)).result).not.toHaveProperty('errorDetail');
    });

    it('a vp_token wins over a stray error param (not treated as a decline)', async () => {
      const { service, key } = await ldp();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK' }] });
      const vp = {
        holder,
        proof: { verificationMethod: 'did:rcw:holder-1#key-1', challenge: 'nonce-1', domain: clientId },
        verifiableCredential: [{ credentialSubject: { id: holder } }],
      };
      await service.submitResponse({ state: 'state-1', error: 'access_denied', vp_token: JSON.stringify({ c: [vp] }) });
      expect((await store.get<any>(key)).status).toBe('verified');
    });

    it('another wallet error is recorded without an errorCode; no vp_token and no error is MALFORMED_CREDENTIAL', async () => {
      const service = makeService();
      const wallet = await seedTxn();
      await service.submitResponse({ state: wallet.state, error: 'invalid_request' });
      const recorded = (await store.get<any>(wallet.key)).result;
      expect(recorded.walletError).toBe('invalid_request');
      expect(recorded).not.toHaveProperty('errorCode');

      const { state, key } = await seedTxn();
      const result = await failed(key, () => service.submitResponse({ state }));
      expect(result.error).toBe('Error: missing vp_token');
      expect(result.errorCode).toBe('MALFORMED_CREDENTIAL');
    });

    it('credentials-service outage on an embedded VC: no errorCode, not SIGNATURE_INVALID', async () => {
      const { run, key } = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ errors: ['Error verifying credential'] });
      const result = await failed(key, run);
      expect(result).not.toHaveProperty('errorCode');
      expect(result.credentials[0]).not.toHaveProperty('errorCode');
      expect(result.error).toBe('Error: credential verification could not be completed');
    });

    it('credentials-service reporting an uncoded failure (identity outage): no errorCode', async () => {
      const { run, key } = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK' }], errors: [{ message: 'Error verifying JWT' }] });
      const result = await failed(key, run);
      expect(result).not.toHaveProperty('errorCode');
    });

    it('credentials-service outage on the VP holder-binding call: no errorCode', async () => {
      const { run, key } = await ldp();
      credentials.verify.mockResolvedValueOnce({ errors: ['Error verifying credential'] });
      const result = await failed(key, run);
      expect(result).not.toHaveProperty('errorCode');
    });

    it('mdoc failures keep the code verifyMdocPresentation classified them with', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('transcript'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: false,
        documents: [],
        error: 'The MSO must be valid at the time of verification',
        code: 'EXPIRED',
      });
      const result = await failed(key, () =>
        service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9ja19tZG9j'] }), mdoc_generated_nonce: 'mgn-1' }),
      );
      expect(result.errorCode).toBe('EXPIRED');
    });

    it('SIGNATURE_INVALID on a bad embedded VC proof, on the transaction and on the credential entry', async () => {
      const { run, key } = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK', revoked: 'OK' }] });
      const result = await failed(key, run);
      expect(result.errorCode).toBe('SIGNATURE_INVALID');
      expect(result.error).toBe('Error: embedded VC signature invalid');
      expect(result.credentials[0].errorCode).toBe('SIGNATURE_INVALID');
    });

    it('passes a known credentials-service code through (ISSUER_KEY_UNRESOLVED), ignores unknown ones', async () => {
      const a = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK' }], errors: [{ message: 'x', code: 'ISSUER_KEY_UNRESOLVED' }] });
      expect((await failed(a.key, a.run)).errorCode).toBe('ISSUER_KEY_UNRESOLVED');

      await store.del('oid4vp:txn:txn-1');
      const b = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'NOK' }], errors: [{ message: 'x', code: 'WHATEVER' }] });
      expect((await failed(b.key, b.run)).errorCode).toBe('SIGNATURE_INVALID');
    });

    it('REVOKED when the embedded VC is revoked', async () => {
      const { run, key } = await ldp();
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'NOK' }] });
      const result = await failed(key, run);
      expect(result.errorCode).toBe('REVOKED');
      expect(result.credentials[0]).toMatchObject({ errorCode: 'REVOKED', error: 'embedded VC revoked' });
    });

    it('EXPIRED / NOT_YET_VALID / MALFORMED_CREDENTIAL for the validity window', async () => {
      const cases: Array<[Record<string, any>, string]> = [
        [{ expired: 'NOK' }, 'EXPIRED'],
        [{ validFrom: 'NOK' }, 'NOT_YET_VALID'],
      ];
      for (const [verdict, code] of cases) {
        credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', ...verdict }] });
        await store.del('oid4vp:txn:txn-1');
        const { run, key } = await ldp();
        const result = await failed(key, run);
        expect(result.errorCode).toBe(code);
        expect(result.credentials[0].errorCode).toBe(code);
      }
    });

    it('HOLDER_BINDING_FAILED on a subject/holder mismatch and on a failed VP proof', async () => {
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK' }] });
      const a = await ldp({ credentialSubject: { id: 'did:rcw:someone-else' } });
      expect((await failed(a.key, a.run)).errorCode).toBe('HOLDER_BINDING_FAILED');

      await store.del('oid4vp:txn:txn-1');
      credentials.verify.mockReset();
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'NOK' }] });
      const b = await ldp();
      const result = await failed(b.key, b.run);
      expect(result.error).toBe('Error: ldp_vc presentation invalid');
      expect(result.errorCode).toBe('HOLDER_BINDING_FAILED');
    });

    it('NONCE_MISMATCH on a wrong VP challenge or domain', async () => {
      const a = await ldp({}, { challenge: 'wrong' });
      expect((await failed(a.key, a.run)).errorCode).toBe('NONCE_MISMATCH');
      await store.del('oid4vp:txn:txn-1');
      const b = await ldp({}, { domain: 'redirect_uri:https://other.example' });
      expect((await failed(b.key, b.run)).errorCode).toBe('NONCE_MISMATCH');
    });

    it('CLAIMS_NOT_SATISFIED when DCQL / PEX are not satisfied or a query has no presentation', async () => {
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK' }] });
      const a = await ldp();
      dcql.evaluate.mockReturnValue({ satisfied: false, reason: 'missing claim x' });
      expect((await failed(a.key, a.run)).errorCode).toBe('CLAIMS_NOT_SATISFIED');

      await store.del('oid4vp:txn:txn-1');
      const service = makeService();
      const { state, key } = await seedTxn();
      const none = await failed(key, () => service.submitResponse({ state, vp_token: JSON.stringify({ other: ['x'] }) }));
      expect(none.errorCode).toBe('CLAIMS_NOT_SATISFIED');
    });

    it('MALFORMED_CREDENTIAL for an unparseable / wrongly shaped vp_token and a non-JWT string presentation', async () => {
      const service = makeService();
      const { state, key } = await seedTxn();
      expect((await failed(key, () => service.submitResponse({ state, vp_token: '{nope' }))).errorCode).toBe(
        'MALFORMED_CREDENTIAL',
      );
      await store.del('oid4vp:txn:txn-1');
      const s2 = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'jwt_vc_json' }] } });
      const garbage = await failed(s2.key, () => service.submitResponse({ state: s2.state, vp_token: JSON.stringify({ c: ['not-a-jwt'] }) }));
      expect(garbage.errorCode).toBe('MALFORMED_CREDENTIAL');
    });

    it('MALFORMED_CREDENTIAL for a bad PEX presentation_submission', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({
        queryMode: 'pex',
        presentationDefinition: { input_descriptors: [{ id: 'd1' }] },
        dcqlQuery: undefined,
      });
      const result = await failed(key, () => service.submitResponse({ state, vp_token: 'x', presentation_submission: '{bad' }));
      expect(result.errorCode).toBe('MALFORMED_CREDENTIAL');
    });

    it('SD-JWT: KB-JWT failure -> HOLDER_BINDING_FAILED, other proof failure -> SIGNATURE_INVALID', async () => {
      const sdJwt = `${fakeJwt({ vct: 'TestVct', sub: holder })}~`;
      const run = async (verifyRes: any) => {
        await store.del('oid4vp:txn:txn-1');
        const service = makeService();
        const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
        credentials.verify.mockResolvedValue(verifyRes);
        return failed(key, () => service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) }));
      };
      const kb = await run({ checks: [{ proof: 'NOK', replay: 'NOK' }] });
      expect(kb.errorCode).toBe('HOLDER_BINDING_FAILED');
      expect(kb.error).toBe('Error: SD-JWT+KB presentation invalid (signature, nonce, or audience)');
      expect((await run({ checks: [{ proof: 'NOK' }] })).errorCode).toBe('SIGNATURE_INVALID');
      // credentials-service unreachable: no verdict, so no errorCode
      expect((await run({ errors: ['Error verifying credential'] })).errorCode).toBeUndefined();
    });

    it('mso_mdoc: failed presentation -> SIGNATURE_INVALID; missing mdoc_generated_nonce -> MALFORMED_CREDENTIAL', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      const noNonce = await failed(key, () => service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9jaw'] }) }));
      expect(noNonce.errorCode).toBe('MALFORMED_CREDENTIAL');

      await store.del('oid4vp:txn:txn-1');
      const s2 = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('t'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({ verified: false, error: 'bad sig', documents: [] });
      const bad = await failed(s2.key, () =>
        service.submitResponse({ state: s2.state, vp_token: JSON.stringify({ c: ['bW9jaw'] }), mdoc_generated_nonce: 'm' }),
      );
      expect(bad.errorCode).toBe('SIGNATURE_INVALID');
    });

    it('an unclassified internal failure has no errorCode (rather than a wrong one)', async () => {
      const { run, key } = await ldp();
      credentials.verify.mockRejectedValue(new Error('boom'));
      const result = await failed(key, run);
      expect(result.error).toBe('Error: boom');
      expect(result).not.toHaveProperty('errorCode');
    });

    it('the wallet-facing 403 body never carries errorCode', async () => {
      const { run } = await ldp({ expirationDate: iso(-3600) });
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', expired: 'NOK' }] });
      try {
        await run();
        throw new Error('expected rejection');
      } catch (e: any) {
        expect(e.getResponse()).not.toHaveProperty('errorCode');
        expect(Object.keys(e.getResponse()).sort()).toEqual(['checks', 'error', 'verified']);
      }
    });
  });

  describe('legacy checks.revocation is not reported OK when nothing was checked', () => {
    const holder = 'did:rcw:holder-1';

    it('SD-JWT: NOT_CHECKED when credentials-service omits `revoked`, OK when it says OK', async () => {
      const sdJwt = `${fakeJwt({ vct: 'TestVct', sub: holder })}~`;
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      for (const [verifyRes, expected] of [
        [{ checks: [{ proof: 'OK' }] }, 'NOT_CHECKED'],
        [{ checks: [{ proof: 'OK', revoked: 'OK' }] }, 'OK'],
      ] as const) {
        await store.del('oid4vp:txn:txn-1');
        const service = makeService();
        const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
        credentials.verify.mockResolvedValue(verifyRes);
        await service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) });
        expect((await store.get<any>(key)).result.checks.revocation).toBe(expected);
      }
    });

    it('ldp: NOT_CHECKED if any embedded credential was not revocation-checked', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'ldp_vc' }] } });
      const vc = { issuer: 'did:web:i', credentialSubject: { id: holder } };
      const vp = { holder, proof: { verificationMethod: 'did:rcw:holder-1#key-1', challenge: 'nonce-1', domain: clientId }, verifiableCredential: [vc, vc] };
      credentials.verify
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] }) // the VP's own proof
        .mockResolvedValueOnce({ checks: [{ proof: 'OK', revoked: 'OK' }] })
        .mockResolvedValueOnce({ checks: [{ proof: 'OK' }] });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: [vp] }) });
      const stored = await store.get<any>(key);
      expect(stored.result.checks.revocation).toBe('NOT_CHECKED');
      expect(stored.result.credentials.map((c: any) => c.checks.status)).toEqual(['OK', 'NOT_CHECKED']);
    });

    it('mso_mdoc: always NOT_CHECKED (no revocation mechanism)', async () => {
      const service = makeService();
      const { state, key } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'mso_mdoc' }] } });
      (buildSessionTranscript as jest.Mock).mockReturnValue(Buffer.from('t'));
      (verifyMdocPresentation as jest.Mock).mockResolvedValue({
        verified: true,
        documents: [{ docType: 'org.iso.18013.5.1.mDL', claims: {}, issuerCertificate: 'Y2VydA==' }],
      });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: ['bW9jaw'] }), mdoc_generated_nonce: 'm' });
      const result = (await store.get<any>(key)).result;
      expect(result.checks.revocation).toBe('NOT_CHECKED');
      expect(result.credentials[0].checks.status).toBe('NOT_CHECKED');
    });
  });

  describe('getStatus', () => {
    it('returns the stored status and result', async () => {
      const service = makeService();
      const { id } = await seedTxn({ status: 'verified', result: { verified: true, checks: {} } });
      const status = await service.getStatus(id);
      expect(status).toEqual({ status: 'verified', verified: true, checks: {} });
    });

    it('throws NotFoundException for an unknown transaction id', async () => {
      const service = makeService();
      await expect(service.getStatus('nope')).rejects.toThrow(NotFoundException);
    });

    it('keeps a pending transaction readable (not consumed)', async () => {
      const service = makeService();
      const { id } = await seedTxn();
      expect(await service.getStatus(id)).toEqual({ status: 'pending' });
      expect(await service.getStatus(id)).toEqual({ status: 'pending' });
    });

    it('POST /vp/response then status: credentials[] with the dates credentials-service judged', async () => {
      const service = makeService();
      const { id, state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const sdJwt = `${fakeJwt({ vct: 'TestVct', iss: 'did:web:issuer.example', sub: 'did:rcw:holder-1', exp: 4102444800, nbf: 1700000000 })}~`;
      credentials.verify.mockResolvedValue({
        checks: [{ proof: 'OK' }],
        validity: { notBefore: '2023-11-14T22:13:20.000Z', notAfter: '2100-01-01T00:00:00.000Z' },
      });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) });

      const status: any = await service.getStatus(id);
      expect(status.status).toBe('verified');
      expect(status.verified).toBe(true);
      expect(status.credentials).toEqual([
        {
          queryId: 'c',
          format: 'dc+sd-jwt',
          issuer: 'did:web:issuer.example',
          type: 'TestVct',
          validFrom: '2023-11-14T22:13:20.000Z',
          validUntil: '2100-01-01T00:00:00.000Z',
          // no `revoked` check returned by credentials-service -> not checked, never a hardcoded OK
          checks: { signature: 'OK', validity: 'OK', status: 'NOT_CHECKED' },
        },
      ]);
      // readable again until the TTL
      expect(await service.getStatus(id)).toEqual(status);
    });

    it('the report dates are null when credentials-service returns no validity window', async () => {
      const service = makeService();
      const { id, state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK' }] });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: [`${fakeJwt({ vct: 'T', exp: 4102444800 })}~`] }) });
      const status: any = await service.getStatus(id);
      expect(status.credentials[0]).toMatchObject({ validFrom: null, validUntil: null });
    });

    it('consume=true: a final result is returned once, the second read is not found', async () => {
      const service = makeService();
      const { id, state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK' }] });
      dcql.evaluate.mockReturnValue({ satisfied: true, matched: {} });
      await service.submitResponse({ state, vp_token: JSON.stringify({ c: [`${fakeJwt({ vct: 'T' })}~`] }) });

      expect(((await service.getStatus(id, true)) as any).status).toBe('verified');
      await expect(service.getStatus(id, true)).rejects.toThrow(NotFoundException);
      await expect(service.getStatus(id)).rejects.toThrow(NotFoundException);
      // the state index goes with it, so a late/replayed wallet post cannot resurrect it
      await expect(service.submitResponse({ state, vp_token: '{}' })).rejects.toThrow();
    });

    it('consume=true on a pending transaction does not consume it', async () => {
      const service = makeService();
      const { id, state } = await seedTxn();
      expect(await service.getStatus(id, true)).toEqual({ status: 'pending' });
      expect(await service.getStatus(id, true)).toEqual({ status: 'pending' });
      expect(await store.get(`oid4vp:state:${state}`)).not.toBeNull();
    });

    it('a failed result carries the failing credential and stays readable', async () => {
      const service = makeService();
      const { id, state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const sdJwt = `${fakeJwt({ vct: 'TestVct', exp: 1 })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', expired: 'NOK' }] });
      await expect(service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) })).rejects.toThrow();

      const status: any = await service.getStatus(id);
      expect(status.status).toBe('failed');
      expect(status.credentials[0]).toMatchObject({
        queryId: 'c',
        checks: { signature: 'OK', validity: 'FAILED', status: 'OK' },
        error: 'embedded VC expired',
      });
      expect(await service.getStatus(id)).toEqual(status);
    });

    it('failed status exposes errorCode next to the legacy error text; consume drops the state index too', async () => {
      const service = makeService();
      const { id, state } = await seedTxn({ dcqlQuery: { credentials: [{ id: 'c', format: 'vc+sd-jwt' }] } });
      const sdJwt = `${fakeJwt({ vct: 'TestVct', exp: 1 })}~`;
      credentials.verify.mockResolvedValue({ checks: [{ proof: 'OK', revoked: 'OK', expired: 'NOK' }] });
      await expect(service.submitResponse({ state, vp_token: JSON.stringify({ c: [sdJwt] }) })).rejects.toThrow();

      const status: any = await service.getStatus(id);
      expect(status).toMatchObject({
        status: 'failed',
        verified: false,
        error: 'Error: embedded VC expired',
        errorCode: 'EXPIRED',
      });
      expect(status.credentials[0]).toMatchObject({ error: 'embedded VC expired', errorCode: 'EXPIRED' });
      expect(await store.get(`oid4vp:state:${state}`)).not.toBeNull();
      await service.getStatus(id, true);
      expect(await store.get(`oid4vp:state:${state}`)).toBeNull();
    });

    it('a pending transaction keeps both the txn and the state index', async () => {
      const service = makeService();
      const { id, state } = await seedTxn();
      await service.getStatus(id);
      expect(await store.get(`oid4vp:state:${state}`)).not.toBeNull();
    });

    it('a verified result carries no errorCode', async () => {
      const service = makeService();
      const { id } = await seedTxn({ status: 'verified', result: { verified: true, checks: {}, credentials: [] } });
      expect(await service.getStatus(id)).not.toHaveProperty('errorCode');
    });
  });
});
