import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Oid4vciService } from './oid4vci.service';
import { MemoryStoreService } from '../session/memory-store.service';
import { Oid4vciSchemaConfig } from '../clients/schema.client';
import { normalizeVct } from './vct.util';

describe('Oid4vciService', () => {
  const ORIGINAL_ENV = process.env;
  let store: MemoryStoreService;
  let credentials: any;
  let schema: any;
  let tokens: any;
  let pop: any;

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    process.env.PUBLIC_URL = 'https://issuer.example';
    store = new MemoryStoreService();
    credentials = { issue: jest.fn(), verify: jest.fn(), getStatusList: jest.fn() };
    schema = { getOid4vciConfigs: jest.fn(), getSchema: jest.fn() };
    tokens = {
      getIssuerDid: jest.fn().mockReturnValue('did:rcw:issuer1'),
      mintAccessToken: jest.fn().mockResolvedValue('minted.access.token'),
      validateAccessToken: jest.fn(),
      // Keycloak disabled: this service is its own (pre-auth) authorization server.
      authorizationServers: jest.fn().mockReturnValue(['https://issuer.example']),
    };
    pop = { verifyJwtProof: jest.fn() };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  function makeService() {
    // claimSources is only consulted on the Keycloak (authorization_code) path.
    return new Oid4vciService(store as any, credentials, schema, tokens, pop, {} as any);
  }

  function makeSchemaConfig(overrides: Partial<Oid4vciSchemaConfig> = {}): Oid4vciSchemaConfig {
    return {
      schemaId: 'did:schema:teacher',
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

  describe('issuerMetadata', () => {
    it('keys a single-format schema by the bare schemaId', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const meta: any = await service.issuerMetadata();

      expect(meta.credential_configurations_supported['did:schema:teacher']).toBeDefined();
      expect(meta.credential_configurations_supported['did:schema:teacher'].format).toBe('ldp_vc');
    });

    it('keys a multi-format schema by schemaId_format, with vct present only on vc+sd-jwt', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ formats: ['ldp_vc', 'vc+sd-jwt'] }),
      ]);
      const service = makeService();

      const meta: any = await service.issuerMetadata();
      const supported = meta.credential_configurations_supported;

      expect(supported['did:schema:teacher_ldp_vc']).toBeDefined();
      expect(supported['did:schema:teacher_ldp_vc']).not.toHaveProperty('vct');
      expect(supported['did:schema:teacher_dc+sd-jwt']).toBeDefined();
      expect(supported['did:schema:teacher_dc+sd-jwt'].format).toBe('dc+sd-jwt');
      expect(supported['did:schema:teacher_dc+sd-jwt'].vct).toBe(
        normalizeVct('Teacher Credential', 'https://issuer.example'),
      );
    });

    it('keeps the v2.1 signing algorithms and adds the Data Integrity cryptosuites for ldp_vc', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['ldp_vc', 'vc+sd-jwt'] })]);
      const supported = (await makeService().issuerMetadata() as any).credential_configurations_supported;
      expect(supported['did:schema:teacher_ldp_vc'].credential_signing_alg_values_supported)
        .toEqual(['ES256', 'Ed25519Signature2020', 'eddsa-rdfc-2022', 'ecdsa-rdfc-2019']);
      expect(supported['did:schema:teacher_dc+sd-jwt'].credential_signing_alg_values_supported).toEqual(['ES256', 'Ed25519Signature2020']);
    });

    it('an ldp_vc configuration publishes the @context its credentials are issued with', async () => {
      // Inji-SDK wallets build the credential request from credential_definition
      // and refuse to download without its @context.
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['ldp_vc', 'vc+sd-jwt'] })]);
      const meta: any = await makeService().issuerMetadata();
      const def = meta.credential_configurations_supported['did:schema:teacher_ldp_vc'].credential_definition;
      expect(def.type).toEqual(['VerifiableCredential', 'Teacher Credential']);
      expect(def['@context']).toEqual([
        'https://www.w3.org/2018/credentials/v1',
        'https://issuer.example/contexts/Teacher%20Credential',
      ]);
    });

    it('mso_mdoc format has doctype/claims, no credential_definition', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({
          formats: ['mso_mdoc'],
          mdoc: { docType: 'org.iso.18013.5.1.mDL', namespace: 'org.iso.18013.5.1' },
        }),
      ]);
      const service = makeService();

      const meta: any = await service.issuerMetadata();
      const entry = meta.credential_configurations_supported['did:schema:teacher'];

      expect(entry.doctype).toBe('org.iso.18013.5.1.mDL');
      expect(entry.claims).toEqual({ 'org.iso.18013.5.1': {} });
      expect(entry).not.toHaveProperty('credential_definition');
    });

    it('draft13CompatMode uses credentials_supported instead of credential_configurations_supported', async () => {
      process.env.DRAFT13_COMPAT_MODE = 'true';
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const meta: any = await service.issuerMetadata();

      expect(meta.credentials_supported).toBeDefined();
      expect(meta.credential_configurations_supported).toBeUndefined();
    });
  });

  describe('getVctTypeMetadata', () => {
    it('returns vct/name/display for a matching vc+sd-jwt config', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ formats: ['vc+sd-jwt'], vct: 'Teacher Credential', display: [{ name: 'Teacher' }] }),
      ]);
      const service = makeService();

      const meta = await service.getVctTypeMetadata('teacher-credential');
      expect(meta.vct).toBe(normalizeVct('Teacher Credential', 'https://issuer.example'));
      expect(meta.name).toBe('Teacher Credential');
      // A display entry without a locale gets the default one (strict wallets need it).
      expect(meta.display).toEqual([{ name: 'Teacher', locale: 'en-US' }]);
    });

    it('throws NotFoundException when no vc+sd-jwt config matches the slug', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['ldp_vc'] })]);
      const service = makeService();

      await expect(service.getVctTypeMetadata('teacher-credential')).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('createOffer', () => {
    it('derives format from cfg.formats[0] on an exact single-format schemaId match', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });

      expect(res.offer_id).toBeDefined();
      expect(res.credential_offer.credential_configuration_ids).toEqual(['did:schema:teacher']);
      expect(res.qr_data).toContain('openid-credential-offer://');
    });

    it('matches a schemaId_format suffix when the bare schemaId does not match', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ formats: ['ldp_vc', 'vc+sd-jwt'] }),
      ]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher_vc+sd-jwt',
        claims: {},
      });

      // The legacy suffix is accepted on input; final 1.0 publishes the new one.
      expect(res.credential_offer.credential_configuration_ids).toEqual([
        'did:schema:teacher_dc+sd-jwt',
      ]);
    });

    it('accepts the new dc+sd-jwt suffix on input too', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ formats: ['ldp_vc', 'dc+sd-jwt'] }),
      ]);

      const res: any = await makeService().createOffer({
        credential_configuration_id: 'did:schema:teacher_dc+sd-jwt',
        claims: {},
      });

      expect(res.credential_offer.credential_configuration_ids).toEqual([
        'did:schema:teacher_dc+sd-jwt',
      ]);
    });

    it('draft-13 mode publishes and offers the legacy vc+sd-jwt spelling', async () => {
      process.env.DRAFT13_COMPAT_MODE = 'true';
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ formats: ['ldp_vc', 'dc+sd-jwt'] }),
      ]);
      const service = makeService();

      const meta: any = await service.issuerMetadata();
      const offer: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher_dc+sd-jwt',
        claims: {},
      });

      expect(meta.credentials_supported['did:schema:teacher_vc+sd-jwt'].format).toBe('vc+sd-jwt');
      expect(meta.credentials_supported['did:schema:teacher_dc+sd-jwt']).toBeUndefined();
      expect(offer.credential_offer.credentials).toEqual(['did:schema:teacher_vc+sd-jwt']);
    });

    it('falls back to name-based match, preferring a candidate supporting body.format', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ schemaId: 'did:schema:old', formats: ['ldp_vc'] }),
        makeSchemaConfig({ schemaId: 'did:schema:new', formats: ['ldp_vc', 'vc+sd-jwt'] }),
      ]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'Teacher Credential',
        format: 'vc+sd-jwt',
        claims: {},
      });

      expect(res.credential_offer.credential_configuration_ids).toEqual([
        'did:schema:new_dc+sd-jwt',
      ]);
    });

    it('throws NotFoundException for an unknown id/name', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      await expect(
        service.createOffer({ credential_configuration_id: 'nope', claims: {} }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when the requested format is not in cfg.formats', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['ldp_vc'] })]);
      const service = makeService();

      await expect(
        service.createOffer({
          credential_configuration_id: 'did:schema:teacher',
          format: 'vc+sd-jwt',
          claims: {},
        }),
      ).rejects.toThrow(BadRequestException);
    });

    it('throws BadRequestException for mso_mdoc format when cfg.mdoc is missing', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['mso_mdoc'] })]);
      const service = makeService();

      await expect(
        service.createOffer({ credential_configuration_id: 'did:schema:teacher', claims: {} }),
      ).rejects.toThrow(BadRequestException);
    });

    it('tx_code_required returns the PIN beside the offer, and the offer only hints at it', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: {},
        tx_code_required: true,
      });

      expect(res.tx_code).toMatch(/^\d{6}$/);
      const grant = res.credential_offer.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'];
      expect(grant.tx_code).toEqual({ input_mode: 'numeric', length: 6 });
      // The dereferenced offer carries the same hint and no PIN either.
      const dereferenced: any = await service.getOffer(res.offer_id);
      expect(
        dereferenced.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'].tx_code,
      ).toEqual({ input_mode: 'numeric', length: 6 });
    });

    it('an offer without tx_code_required returns no tx_code', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);

      const res: any = await makeService().createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: {},
      });

      expect(res).not.toHaveProperty('tx_code');
    });

    it('stores a code entry with 3 attempts and an expiry', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const res: any = await makeService().createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: {},
        tx_code_required: true,
      });
      const code =
        res.credential_offer.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'][
          'pre-authorized_code'
        ];

      const entry: any = await store.get(`oid4vc:code:${code}`);

      expect(entry).toEqual({
        offerId: res.offer_id,
        attemptsLeft: 3,
        expiresAt: expect.any(Number),
      });
    });

    it('happy path stores the session and returns offer_id/credential_offer/qr_data', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });

      const session = await store.get(`oid4vc:offer:${res.offer_id}`);
      expect(session).not.toBeNull();
      expect(res.credential_offer.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code']).toBeDefined();
    });

    it('stores an expiration_date for the issued credential', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const res: any = await makeService().createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
        expiration_date: '2099-05-26',
      });
      const session: any = await store.get(`oid4vc:offer:${res.offer_id}`);
      expect(session.expirationDate).toBe('2099-05-26T00:00:00.000Z');
    });

    it('refuses an unparseable or past expiration_date', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      for (const expiration_date of ['not-a-date', '2001-01-01']) {
        await expect(
          service.createOffer({ credential_configuration_id: 'did:schema:teacher', claims: {}, expiration_date }),
        ).rejects.toThrow(/expiration_date/);
      }
    });

    it('an offer without expiration_date stores none', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const res: any = await makeService().createOffer({ credential_configuration_id: 'did:schema:teacher', claims: {} });
      const session: any = await store.get(`oid4vc:offer:${res.offer_id}`);
      expect(session.expirationDate).toBeUndefined();
    });

    it('draft13CompatMode returns `credentials` instead of `credential_configuration_ids`', async () => {
      process.env.DRAFT13_COMPAT_MODE = 'true';
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();

      const res: any = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: {},
      });

      expect(res.credential_offer.credentials).toEqual(['did:schema:teacher']);
      expect(res.credential_offer.credential_configuration_ids).toBeUndefined();
    });
  });

  describe('getOffer', () => {
    it('returns the offer object when found', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: {},
      });

      const offer: any = await service.getOffer(created.offer_id);
      expect(offer.credential_configuration_ids).toEqual(['did:schema:teacher']);
    });

    it('throws NotFoundException when not found', async () => {
      const service = makeService();
      await expect(service.getOffer('nonexistent')).rejects.toThrow(NotFoundException);
    });
  });

  describe('token', () => {
    async function createSession(overrides: Record<string, any> = {}) {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });
      if (Object.keys(overrides).length) {
        const session = await store.get<any>(`oid4vc:offer:${created.offer_id}`);
        await store.set(`oid4vc:offer:${created.offer_id}`, { ...session, ...overrides }, 600);
      }
      return { service, created };
    }

    it('rejects an unsupported grant_type', async () => {
      const { service } = await createSession();
      await expect(service.token({ grant_type: 'authorization_code' })).rejects.toThrow(
        'unsupported_grant_type',
      );
    });

    it('rejects a missing pre-authorized_code', async () => {
      const { service } = await createSession();
      await expect(
        service.token({ grant_type: 'urn:ietf:params:oauth:grant-type:pre-authorized_code' }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unknown/already-used code', async () => {
      const { service } = await createSession();
      await expect(
        service.token({
          grant_type: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
          'pre-authorized_code': 'bogus',
        }),
      ).rejects.toThrow(BadRequestException);
    });

    describe('tx_code', () => {
      const GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

      async function createTxOffer() {
        schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
        const service = makeService();
        const created: any = await service.createOffer({
          credential_configuration_id: 'did:schema:teacher',
          claims: { name: 'Alice' },
          tx_code_required: true,
        });
        const code = created.credential_offer.grants[GRANT]['pre-authorized_code'];
        const redeem = (tx?: string, extra: Record<string, any> = {}) =>
          service.token({
            grant_type: GRANT,
            'pre-authorized_code': code,
            ...(tx !== undefined ? { tx_code: tx } : {}),
            ...extra,
          });
        const wrong = created.tx_code === '000000' ? '000001' : '000000';
        return { service, created, code, redeem, wrong };
      }

      it('the correct tx_code mints an access token', async () => {
        const { created, redeem } = await createTxOffer();

        const res = await redeem(created.tx_code);

        expect(res.access_token).toBe('minted.access.token');
      });

      it('draft-13 user_pin is accepted as the transaction code', async () => {
        const { created, redeem } = await createTxOffer();

        const res = await redeem(undefined, { user_pin: created.tx_code });

        expect(res.access_token).toBe('minted.access.token');
      });

      it('a wrong tx_code is invalid_grant and the correct one still works afterwards', async () => {
        const { created, redeem, wrong } = await createTxOffer();

        await expect(redeem(wrong)).rejects.toThrow('invalid_grant: wrong tx_code');
        const res = await redeem(created.tx_code);

        expect(res.access_token).toBe('minted.access.token');
      });

      it('three wrong attempts kill the offer, even for the correct tx_code', async () => {
        const { created, code, redeem, wrong } = await createTxOffer();

        for (let i = 0; i < 3; i++) {
          await expect(redeem(wrong)).rejects.toThrow('invalid_grant: wrong tx_code');
        }

        await expect(redeem(created.tx_code)).rejects.toThrow('invalid_grant: bad or used code');
        expect(await store.get(`oid4vc:offer:${created.offer_id}`)).toBeNull();
        expect(await store.get(`oid4vc:code:${code}`)).toBeNull();
      });

      it('a missing tx_code is invalid_request and does not spend an attempt', async () => {
        const { created, redeem } = await createTxOffer();

        for (let i = 0; i < 4; i++) {
          await expect(redeem()).rejects.toThrow('invalid_request: missing tx_code');
        }
        const res = await redeem(created.tx_code);

        expect(res.access_token).toBe('minted.access.token');
      });

      it('a wrong guess does not extend the offer lifetime', async () => {
        const { code, redeem, wrong } = await createTxOffer();
        const before: any = await store.get(`oid4vc:code:${code}`);

        await expect(redeem(wrong)).rejects.toThrow('invalid_grant: wrong tx_code');
        const after: any = await store.get(`oid4vc:code:${code}`);

        expect(after.expiresAt).toBe(before.expiresAt);
        expect(after.attemptsLeft).toBe(2);
      });

      it('two parallel redemptions with the correct tx_code: exactly one succeeds', async () => {
        const { created, redeem } = await createTxOffer();

        const results = await Promise.allSettled([redeem(created.tx_code), redeem(created.tx_code)]);

        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      });
    });

    it('happy path mints an access token and returns the token response; code is single-use', async () => {
      const { service, created } = await createSession();
      const offer: any = await service.getOffer(created.offer_id);
      const preAuthCode = offer.grants['urn:ietf:params:oauth:grant-type:pre-authorized_code'][
        'pre-authorized_code'
      ];

      const res = await service.token({
        grant_type: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
        'pre-authorized_code': preAuthCode,
      });

      expect(res.access_token).toBe('minted.access.token');
      expect(res.token_type).toBe('Bearer');
      expect(res.expires_in).toBe(300);
      expect(typeof res.c_nonce).toBe('string');
      expect(res.c_nonce_expires_in).toBe(300);
      expect(tokens.mintAccessToken).toHaveBeenCalledWith({
        sub: created.offer_id,
        credential_configuration_id: 'did:schema:teacher',
      });

      await expect(
        service.token({
          grant_type: 'urn:ietf:params:oauth:grant-type:pre-authorized_code',
          'pre-authorized_code': preAuthCode,
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('issueNonce', () => {
    it('returns a plausible base64url string and stores it', async () => {
      const service = makeService();
      const nonce = await service.issueNonce();

      expect(typeof nonce).toBe('string');
      expect(nonce).toMatch(/^[A-Za-z0-9_-]+$/);
      const stored = await store.getdel(`oid4vc:nonce:${nonce}`);
      expect(stored).toBe('1');
    });
  });

  describe('credential', () => {
    async function seedOfferAndToken() {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: created.offer_id }, source: 'preauth' });
      return { service, created };
    }

    it('throws BadRequestException when body.proof.jwt is missing', async () => {
      const { service } = await seedOfferAndToken();
      await expect(service.credential('Bearer tok', {})).rejects.toThrow(BadRequestException);
    });

    it('reads the proof from proofs.jwt[0] (OID4VCI 1.0) as well as proof.jwt', async () => {
      const { service } = await seedOfferAndToken();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce: 'not-a-real-nonce' }),
      ).toString('base64url')}.sig`;

      // Reaching the nonce check (not "Missing proof.jwt") shows the proof was found.
      await expect(service.credential('Bearer tok', { proofs: { jwt: [proofJwt] } })).rejects.toMatchObject({
        response: { error: 'invalid_or_missing_proof' },
      });
    });

    it('throws BadRequestException with a fresh c_nonce when the proof nonce is not a live c_nonce', async () => {
      const { service } = await seedOfferAndToken();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce: 'not-a-real-nonce' }),
      ).toString('base64url')}.sig`;

      try {
        await service.credential('Bearer tok', { proof: { jwt: proofJwt } });
        fail('expected rejection');
      } catch (err: any) {
        expect(err).toBeInstanceOf(BadRequestException);
        const response = err.getResponse();
        expect(response.error).toBe('invalid_or_missing_proof');
        expect(typeof response.c_nonce).toBe('string');
      }
      expect(pop.verifyJwtProof).not.toHaveBeenCalled();
    });

    it('throws BadRequestException("invalid_proof: ...") when pop.verifyJwtProof returns valid:false', async () => {
      const { service, created } = await seedOfferAndToken();
      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({ valid: false, error: 'bad signature' });

      await expect(
        service.credential('Bearer tok', { proof: { jwt: proofJwt } }),
      ).rejects.toThrow('invalid_proof: bad signature');
      expect(created).toBeDefined();
    });

    it('a session with deferredClaimId still issues directly since isClaimReady is a stub returning true', async () => {
      const { service, created } = await seedOfferAndToken();
      const session = await store.get<any>(`oid4vc:offer:${created.offer_id}`);
      await store.set(`oid4vc:offer:${created.offer_id}`, { ...session, deferredClaimId: 'claim-1' }, 600);

      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({ valid: true, holderDid: 'did:jwk:xyz' });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });

      const res = await service.credential('Bearer tok', { proof: { jwt: proofJwt } });

      expect(res.credential).toEqual({ id: 'vc-1' });
      expect(res).not.toHaveProperty('transaction_id');
      expect(credentials.issue).toHaveBeenCalledTimes(1);
    });

    it('happy path calls credentials.issue with the right shape and returns {credential, c_nonce, format}', async () => {
      const { service, created } = await seedOfferAndToken();
      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({
        valid: true,
        holderDid: 'did:jwk:holder1',
        holderJwk: { kty: 'EC' },
        holderKid: undefined,
      });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });

      const res = await service.credential('Bearer tok', { proof: { jwt: proofJwt } });

      expect(res).toEqual({
        credential: { id: 'vc-1' },
        credentials: [{ credential: { id: 'vc-1' } }],
        c_nonce: expect.any(String),
        format: 'ldp_vc',
      });
      const issueArg = credentials.issue.mock.calls[0][0];
      expect(issueArg.credential['@context']).toEqual(
        expect.arrayContaining(['https://www.w3.org/2018/credentials/v1']),
      );
      expect(issueArg.credential.type).toEqual(['VerifiableCredential', 'Teacher Credential']);
      expect(issueArg.credential.issuer).toBe('did:rcw:issuer1');
      expect(issueArg.credential.credentialSubject).toEqual({ id: 'did:jwk:holder1', name: 'Alice' });
      expect(issueArg.credentialSchemaId).toBe('did:schema:teacher');
      expect(issueArg.format).toBe('ldp_vc');
      expect(created).toBeDefined();
    });

    it('treats an offer stored with the legacy vc+sd-jwt format as dc+sd-jwt', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig({ formats: ['dc+sd-jwt'] })]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });
      const session = await store.get<any>(`oid4vc:offer:${created.offer_id}`);
      await store.set(`oid4vc:offer:${created.offer_id}`, { ...session, format: 'vc+sd-jwt' }, 600);
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: created.offer_id }, source: 'preauth' });
      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({ valid: true, holderDid: 'did:jwk:holder1' });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });

      await service.credential('Bearer tok', { proof: { jwt: proofJwt } });

      const issueArg = credentials.issue.mock.calls[0][0];
      expect(issueArg.format).toBe('dc+sd-jwt');
      expect(issueArg.vct).toBe(normalizeVct('Teacher Credential', 'https://issuer.example'));
    });

    describe('one offer, one credential', () => {
      async function readyToIssue() {
        const { service, created } = await seedOfferAndToken();
        pop.verifyJwtProof.mockResolvedValue({ valid: true, holderDid: 'did:jwk:holder1' });
        credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });
        const request = async () => {
          const nonce = await service.issueNonce();
          const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
            JSON.stringify({ nonce }),
          ).toString('base64url')}.sig`;
          return service.credential('Bearer tok', { proof: { jwt: proofJwt } });
        };
        return { created, request };
      }

      it('a second credential request on the same offer is refused, with a fresh nonce and proof', async () => {
        const { request } = await readyToIssue();

        await request();

        await expect(request()).rejects.toThrow('Offer session expired');
        expect(credentials.issue).toHaveBeenCalledTimes(1);
      });

      it('the offer is gone from the store after issuance', async () => {
        const { created, request } = await readyToIssue();

        await request();

        expect(await store.get(`oid4vc:offer:${created.offer_id}`)).toBeNull();
      });

      it('two concurrent requests issue exactly one credential', async () => {
        const { request } = await readyToIssue();

        const results = await Promise.allSettled([request(), request()]);

        expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
        expect(credentials.issue).toHaveBeenCalledTimes(1);
      });

      it('a signing failure puts the offer back so the wallet can retry', async () => {
        const { created, request } = await readyToIssue();
        credentials.issue.mockRejectedValueOnce(new Error('credentials-service down'));

        await expect(request()).rejects.toThrow('credentials-service down');
        expect(await store.get(`oid4vc:offer:${created.offer_id}`)).not.toBeNull();

        const res = await request();
        expect(res.credential).toEqual({ id: 'vc-1' });
      });
    });

    it('passes schema-config disclosable through to credentials.issue', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({ disclosable: ['name', 'birthdate'] }),
      ]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: created.offer_id }, source: 'preauth' });
      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({ valid: true, holderDid: 'did:jwk:holder1' });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });

      await service.credential('Bearer tok', { proof: { jwt: proofJwt } });

      const issueArg = credentials.issue.mock.calls[0][0];
      expect(issueArg.disclosable).toEqual(['name', 'birthdate']);
    });

    it('omits disclosable from credentials.issue when the schema config does not set it', async () => {
      const { service } = await seedOfferAndToken();
      const nonce = await service.issueNonce();
      const proofJwt = `${Buffer.from(JSON.stringify({ alg: 'ES256' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ nonce }),
      ).toString('base64url')}.sig`;
      pop.verifyJwtProof.mockResolvedValue({ valid: true, holderDid: 'did:jwk:holder1' });
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-1' } });

      await service.credential('Bearer tok', { proof: { jwt: proofJwt } });

      const issueArg = credentials.issue.mock.calls[0][0];
      expect(issueArg).not.toHaveProperty('disclosable');
    });
  });

  describe('deferred', () => {
    async function seedDeferredTxn() {
      schema.getOid4vciConfigs.mockResolvedValue([makeSchemaConfig()]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { name: 'Alice' },
      });
      const session = await store.get<any>(`oid4vc:offer:${created.offer_id}`);
      await store.set(`oid4vc:offer:${created.offer_id}`, { ...session, deferredClaimId: 'claim-1' }, 600);
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: created.offer_id }, source: 'preauth' });

      const txId = 'txn-1';
      await store.set(
        `oid4vc:deferred:${txId}`,
        {
          offerId: created.offer_id,
          tokenSub: created.offer_id,
          holderDid: 'did:jwk:holder1',
          holderJwk: { kty: 'EC' },
        },
        600,
      );
      return { service, txId };
    }

    it('rejects a transaction polled with a different access token', async () => {
      const { service, txId } = await seedDeferredTxn();
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: 'someone-else' }, source: 'preauth' });

      await expect(service.deferred('Bearer tok', { transaction_id: txId })).rejects.toThrow(
        /belongs to another access token/,
      );
    });

    it('rejects a transaction stored without a tokenSub (fails closed)', async () => {
      const { service, txId } = await seedDeferredTxn();
      const txn = await store.get<any>(`oid4vc:deferred:${txId}`);
      delete txn.tokenSub;
      await store.set(`oid4vc:deferred:${txId}`, txn, 600);

      await expect(service.deferred('Bearer tok', { transaction_id: txId })).rejects.toThrow(
        /belongs to another access token/,
      );
    });

    it('consumes the offer when the deferred credential is issued', async () => {
      const { service, txId } = await seedDeferredTxn();
      const txn = await store.get<any>(`oid4vc:deferred:${txId}`);
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-deferred' } });

      await service.deferred('Bearer tok', { transaction_id: txId });

      expect(await store.get(`oid4vc:offer:${txn.offerId}`)).toBeNull();
    });

    it('throws BadRequestException when transaction_id is missing', async () => {
      const { service } = await seedDeferredTxn();
      await expect(service.deferred('Bearer tok', {})).rejects.toThrow(BadRequestException);
    });

    it('throws NotFoundException for an unknown transaction_id', async () => {
      const { service } = await seedDeferredTxn();
      await expect(
        service.deferred('Bearer tok', { transaction_id: 'nonexistent' }),
      ).rejects.toThrow(NotFoundException);
    });

    it('throws BadRequestException when the underlying offer is gone', async () => {
      const { service, txId } = await seedDeferredTxn();
      // Simulate the offer expiring after the deferred txn was created.
      const txn = await store.get<any>(`oid4vc:deferred:${txId}`);
      await store.del(`oid4vc:offer:${txn.offerId}`);

      await expect(service.deferred('Bearer tok', { transaction_id: txId })).rejects.toThrow(
        BadRequestException,
      );
    });

    it('happy path issues the credential and deletes the deferred txn (single-use)', async () => {
      const { service, txId } = await seedDeferredTxn();
      credentials.issue.mockResolvedValue({ credential: { id: 'vc-deferred' } });

      const res = await service.deferred('Bearer tok', { transaction_id: txId });
      expect(res.credential).toEqual({ id: 'vc-deferred' });
      expect(res.format).toBe('ldp_vc');

      await expect(
        service.deferred('Bearer tok', { transaction_id: txId }),
      ).rejects.toThrow(NotFoundException);
    });
  });

  describe('notification', () => {
    it('resolves without throwing when validateAccessToken succeeds', async () => {
      const service = makeService();
      tokens.validateAccessToken.mockResolvedValue({ payload: { sub: 'offer-1' }, source: 'preauth' });

      await expect(service.notification('Bearer tok', { event: 'credential_accepted' })).resolves.toBeUndefined();
    });

    it('propagates rejection when validateAccessToken rejects', async () => {
      const service = makeService();
      tokens.validateAccessToken.mockRejectedValue(new Error('bad token'));

      await expect(service.notification('Bearer tok', {})).rejects.toThrow('bad token');
    });
  });

  describe('buildMdocNamespaces (nice-to-have direct coverage)', () => {
    it('maps claims into namespace buckets, honoring elementMapping overrides', async () => {
      schema.getOid4vciConfigs.mockResolvedValue([
        makeSchemaConfig({
          formats: ['mso_mdoc'],
          mdoc: {
            docType: 'org.iso.18013.5.1.mDL',
            namespace: 'org.iso.18013.5.1',
            elementMapping: { custom_claim: { namespace: 'org.iso.18013.5.1.aamva', elementIdentifier: 'custom' } },
          },
        }),
      ]);
      const service = makeService();
      const created = await service.createOffer({
        credential_configuration_id: 'did:schema:teacher',
        claims: { given_name: 'Alice', custom_claim: 'value1' },
      });
      const session = await store.get<any>(`oid4vc:offer:${created.offer_id}`);

      const namespaces = (service as any).buildMdocNamespaces(session);

      expect(namespaces).toEqual({
        'org.iso.18013.5.1': { given_name: 'Alice' },
        'org.iso.18013.5.1.aamva': { custom: 'value1' },
      });
    });
  });
});