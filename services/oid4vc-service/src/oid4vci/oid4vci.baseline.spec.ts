import { Oid4vciService } from './oid4vci.service';
import { MemoryStoreService } from '../session/memory-store.service';
import { Oid4vciSchemaConfig } from '../clients/schema.client';
import { normalizeVct } from './vct.util';

// Golden output of the OID4VCI endpoints: issuer metadata, pre-authorized offer,
// token response and credential response, in draft-13 and final 1.0 modes.
//
// - The `draft-13` block pins the wire format draft-13 wallets depend on.
// - The `final 1.0` block pins the OpenID4VCI 1.0 wire format. The two blocks
//   differ only in the SD-JWT format id (`vc+sd-jwt` vs `dc+sd-jwt`).
// - Expected values are literal on purpose, never built from the code under test.

const PREAUTH = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';
const ISSUER = 'https://issuer.example';
const SCHEMA_ID = 'did:schema:teacher';

const modes = [
  { name: 'draft-13', draft13: true },
  { name: 'final 1.0', draft13: false },
];

describe.each(modes)('OID4VCI baseline ($name)', ({ draft13 }) => {
  const ORIGINAL_ENV = process.env;
  let store: MemoryStoreService;
  let credentials: any;
  let schema: any;
  let tokens: any;
  let pop: any;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    // Anything a developer shell might set that changes the output below.
    for (const key of [
      'ADVERTISE_OWN_CREDENTIALS_ONLY',
      'ISSUER_DISPLAY_NAME',
      'ISSUER_DISPLAY_LOGO_URI',
      'ISSUER_DISPLAY_LOCALE',
      'DEFAULT_DISPLAY_LOCALE',
      'OFFER_REQUIRES_STAFF',
      'OFFER_TTL',
      'ACCESS_TOKEN_TTL',
      'NONCE_TTL',
      'INTERNAL_URL',
    ]) {
      delete process.env[key];
    }
    process.env.PUBLIC_URL = ISSUER;
    if (draft13) process.env.DRAFT13_COMPAT_MODE = 'true';
    else delete process.env.DRAFT13_COMPAT_MODE;

    store = new MemoryStoreService();
    credentials = { issue: jest.fn() };
    schema = { getOid4vciConfigs: jest.fn() };
    tokens = {
      getIssuerDid: jest.fn().mockReturnValue('did:rcw:issuer1'),
      mintAccessToken: jest.fn().mockResolvedValue('minted.access.token'),
      validateAccessToken: jest.fn(),
      authorizationServers: jest.fn().mockReturnValue([ISSUER]),
    };
    pop = { verifyJwtProof: jest.fn() };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function makeService() {
    return new Oid4vciService(store as any, credentials, schema, tokens, pop, {} as any);
  }

  function makeSchemaConfig(overrides: Partial<Oid4vciSchemaConfig> = {}): Oid4vciSchemaConfig {
    return {
      schemaId: SCHEMA_ID,
      version: '1.0',
      name: 'Teacher Credential',
      type: 'record',
      tags: ['teacher'],
      formats: ['ldp_vc'],
      vct: 'Teacher Credential',
      display: [],
      schema: {},
      author: 'did:rcw:issuer1',
      ...overrides,
    };
  }

  // The part of the issuer metadata that does not depend on the credential list.
  const issuerBase = {
    credential_issuer: ISSUER,
    authorization_servers: [ISSUER],
    credential_endpoint: `${ISSUER}/oid4vc/credential`,
    nonce_endpoint: `${ISSUER}/oid4vc/nonce`,
    deferred_credential_endpoint: `${ISSUER}/oid4vc/deferred`,
    notification_endpoint: `${ISSUER}/oid4vc/notification`,
  };
  const supportedKey = draft13 ? 'credentials_supported' : 'credential_configurations_supported';

  const commonEntry = {
    scope: 'teacher-credential',
    cryptographic_binding_methods_supported: ['did:web', 'did:key', 'jwk'],
    credential_signing_alg_values_supported: ['ES256', 'Ed25519Signature2020'],
    proof_types_supported: { jwt: { proof_signing_alg_values_supported: ['ES256', 'EdDSA'] } },
    display: [{ locale: 'en-US' }],
    _schema: { id: SCHEMA_ID, version: '1.0', tags: ['teacher'] },
  };

  function proofJwt(nonce: string) {
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    return `${enc({ alg: 'ES256' })}.${enc({ nonce })}.sig`;
  }

  // Creates a pre-authorized offer and returns what the wallet would hold.
  async function createPreAuthOffer(service: Oid4vciService) {
    const created: any = await service.createOffer({
      credential_configuration_id: SCHEMA_ID,
      claims: { name: 'Alice' },
    });
    const code = created.credential_offer.grants[PREAUTH]['pre-authorized_code'] as string;
    return { created, code };
  }

  describe('issuer metadata', () => {
    it('ldp_vc configuration', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);

      const meta = await makeService().issuerMetadata();

      expect(meta).toEqual({
        ...issuerBase,
        [supportedKey]: {
          [SCHEMA_ID]: {
            ...commonEntry,
            credential_signing_alg_values_supported: ['ES256', 'Ed25519Signature2020', 'eddsa-rdfc-2022', 'ecdsa-rdfc-2019'],
            format: 'ldp_vc',
            credential_definition: {
              type: ['VerifiableCredential', 'Teacher Credential'],
              '@context': [
                'https://www.w3.org/2018/credentials/v1',
                `${ISSUER}/contexts/Teacher%20Credential`,
              ],
            },
          },
        },
      });
    });

    it('SD-JWT configuration', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['vc+sd-jwt'] })]);

      const meta: any = await makeService().issuerMetadata();

      expect(meta[supportedKey][SCHEMA_ID]).toEqual({
        ...commonEntry,
        // The one intended difference between the two blocks: final 1.0 says
        // 'dc+sd-jwt', draft-13 must stay 'vc+sd-jwt'.
        format: draft13 ? 'vc+sd-jwt' : 'dc+sd-jwt',
        vct: normalizeVct('Teacher Credential', ISSUER),
      });
    });
  });

  describe('pre-authorized offer', () => {
    it('create response and offer object', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);

      const { created } = await createPreAuthOffer(makeService());

      expect(created).toEqual({
        offer_id: expect.any(String),
        credential_offer_uri: `${ISSUER}/oid4vc/offer/${created.offer_id}`,
        credential_offer: {
          credential_issuer: ISSUER,
          ...(draft13
            ? { credentials: [SCHEMA_ID] }
            : { credential_configuration_ids: [SCHEMA_ID] }),
          grants: {
            [PREAUTH]: {
              'pre-authorized_code': expect.any(String),
              ...(draft13 ? { user_pin_required: false } : {}),
            },
          },
        },
        qr_data: `openid-credential-offer://?credential_offer_uri=${encodeURIComponent(
          `${ISSUER}/oid4vc/offer/${created.offer_id}`,
        )}`,
      });
    });

    it('dereferencing the offer returns the same offer object', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const { created } = await createPreAuthOffer(service);

      expect(await service.getOffer(created.offer_id)).toEqual(created.credential_offer);
    });
  });

  describe('token', () => {
    it('response shape', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const { created, code } = await createPreAuthOffer(service);

      const res = await service.token({ grant_type: PREAUTH, 'pre-authorized_code': code });

      expect(res).toEqual({
        access_token: 'minted.access.token',
        token_type: 'Bearer',
        expires_in: 300,
        c_nonce: expect.any(String),
        c_nonce_expires_in: 300,
      });
      expect(tokens.mintAccessToken).toHaveBeenCalledWith({
        sub: created.offer_id,
        credential_configuration_id: SCHEMA_ID,
      });
    });
  });

  describe('credential', () => {
    async function seed() {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const { created } = await createPreAuthOffer(service);
      tokens.validateAccessToken.mockResolvedValue({
        payload: { sub: created.offer_id },
        source: 'preauth',
      });
      pop.verifyJwtProof.mockResolvedValue({
        valid: true,
        holderDid: 'did:jwk:holder1',
        holderJwk: { kty: 'EC' },
      });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });
      return service;
    }

    const expectedResponse = {
      credential: { id: 'vc-1' },
      credentials: [{ credential: { id: 'vc-1' } }],
      c_nonce: expect.any(String),
      format: 'ldp_vc',
    };

    it('request with proof.jwt (draft-13 style): response shape and issue call', async () => {
      const service = await seed();
      const nonce = await service.issueNonce();

      const res = await service.credential('Bearer tok', { proof: { jwt: proofJwt(nonce) } });

      expect(res).toEqual(expectedResponse);
      expect(credentials.issue).toHaveBeenCalledTimes(1);
      expect(credentials.issue.mock.calls[0][0]).toEqual({
        credential: {
          '@context': [
            'https://www.w3.org/2018/credentials/v1',
            `${ISSUER}/contexts/Teacher%20Credential`,
          ],
          type: ['VerifiableCredential', 'Teacher Credential'],
          issuer: 'did:rcw:issuer1',
          issuanceDate: expect.any(String),
          credentialSubject: { id: 'did:jwk:holder1', name: 'Alice' },
        },
        credentialSchemaId: SCHEMA_ID,
        credentialSchemaVersion: '1.0',
        tags: ['teacher'],
        format: 'ldp_vc',
        holderJwk: { kty: 'EC' },
      });
    });

    it('SD-JWT: credentials-service is given the wire format, and the response says it too', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['vc+sd-jwt'] })]);
      const service = makeService();
      const { created } = await createPreAuthOffer(service);
      tokens.validateAccessToken.mockResolvedValue({
        payload: { sub: created.offer_id },
        source: 'preauth',
      });
      pop.verifyJwtProof.mockResolvedValue({
        valid: true,
        holderDid: 'did:jwk:holder1',
        holderJwk: { kty: 'EC' },
      });
      credentials.issue.mockResolvedValue({ credential: 'sd.jwt~' });
      const nonce = await service.issueNonce();

      const res: any = await service.credential('Bearer tok', { proof: { jwt: proofJwt(nonce) } });

      const wire = draft13 ? 'vc+sd-jwt' : 'dc+sd-jwt';
      expect(res.format).toBe(wire);
      expect(credentials.issue.mock.calls[0][0].format).toBe(wire);
      expect(credentials.issue.mock.calls[0][0].vct).toBe(normalizeVct('Teacher Credential', ISSUER));
    });

    // INTERNAL_URL (container address, no TLD) is only for identity-service's JSON-LD
    // signer. A wallet resolves the context itself, and credo rejects a host without a
    // TLD, so a JWT-signed credential must carry PUBLIC_URL.
    describe('W3C @context when INTERNAL_URL differs from PUBLIC_URL', () => {
      const INTERNAL = 'http://oid4vc-school:3400';

      async function issue(format: string) {
        process.env.INTERNAL_URL = INTERNAL;
        schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: [format] })]);
        const service = makeService();
        const { created } = await createPreAuthOffer(service);
        tokens.validateAccessToken.mockResolvedValue({
          payload: { sub: created.offer_id },
          source: 'preauth',
        });
        pop.verifyJwtProof.mockResolvedValue({
          valid: true,
          holderDid: 'did:jwk:holder1',
          holderJwk: { kty: 'EC' },
        });
        // Echoes the credential it is given, as the ldp_vc signer does. The context is
        // copied here because the service rewrites the returned object afterwards.
        let sent: string[] = [];
        credentials.issue.mockImplementation(async ({ credential }: any) => {
          sent = [...credential['@context']];
          return { credential };
        });
        const nonce = await service.issueNonce();
        const res: any = await service.credential('Bearer tok', { proof: { jwt: proofJwt(nonce) } });
        return { res, sent };
      }

      it('jwt_vc_json is signed with the public context URL', async () => {
        const { sent } = await issue('jwt_vc_json');
        expect(sent[1]).toBe(`${ISSUER}/contexts/Teacher%20Credential`);
      });

      it('ldp_vc is signed with the internal URL and returned with the public one', async () => {
        const { res, sent } = await issue('ldp_vc');
        expect(sent[1]).toBe(`${INTERNAL}/contexts/Teacher%20Credential`);
        expect(res.credential['@context'][1]).toBe(`${ISSUER}/contexts/Teacher%20Credential`);
      });
    });

    it('request with proofs.jwt[0] (1.0 style) is accepted too', async () => {
      const service = await seed();
      const nonce = await service.issueNonce();

      const res = await service.credential('Bearer tok', { proofs: { jwt: [proofJwt(nonce)] } });

      expect(res).toEqual(expectedResponse);
    });

    it('replaying the same request after issuance is refused', async () => {
      const service = await seed();
      const nonce = await service.issueNonce();
      await service.credential('Bearer tok', { proof: { jwt: proofJwt(nonce) } });

      await expect(
        service.credential('Bearer tok', { proof: { jwt: proofJwt(nonce) } }),
      ).rejects.toThrow('Offer session expired');
    });
  });
});
