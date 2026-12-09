import { CredentialFormatService } from './credential-format.service';

// A strict W3C VC-JWT holder requires `nbf` to represent vc.issuanceDate
// exactly, comparing `Date.parse(vc.issuanceDate) / 1000` — unfloored — against
// the integer `nbf`. Millisecond-precision dates make that comparison
// impossible to satisfy, so the invariant is asserted here.
const assertStrictJwtDateInvariant = (claims: any) => {
  expect(Date.parse(claims.vc.issuanceDate) / 1000).toBe(claims.nbf);
  if (claims.vc.expirationDate) {
    expect(Date.parse(claims.vc.expirationDate) / 1000).toBe(claims.exp);
  }
};

describe('CredentialFormatService — jwt_vc_json envelope', () => {
  let service: CredentialFormatService;
  let signJwt: jest.Mock;

  const sign = (credential: any) =>
    (service as any).signJwtVc(credential, { id: 'did:rcw:issuer-1' });

  const credential = (overrides: Record<string, any> = {}) => ({
    id: 'urn:uuid:cred-1',
    type: ['VerifiableCredential', 'Age Verification Credential'],
    issuer: { id: 'did:rcw:issuer-1' },
    issuanceDate: '2026-07-28T07:30:12.345Z',
    credentialSubject: { id: 'did:key:zDnaeholder', birthdate: '1990-01-01' },
    ...overrides,
  });

  beforeEach(() => {
    signJwt = jest.fn().mockResolvedValue('signed.jwt.value');
    service = new CredentialFormatService({ signJwt } as any);
  });

  const claimsOf = () => signJwt.mock.calls[0][1];

  it('embeds a whole-second issuanceDate matching nbf', async () => {
    await sign(credential());
    const claims = claimsOf();

    expect(claims.nbf).toBe(
      Math.floor(Date.parse('2026-07-28T07:30:12.345Z') / 1000)
    );
    expect(claims.vc.issuanceDate).toBe('2026-07-28T07:30:12.000Z');
    assertStrictJwtDateInvariant(claims);
  });

  it('embeds a whole-second expirationDate matching exp', async () => {
    await sign(credential({ expirationDate: '2027-01-01T00:00:00.789Z' }));
    const claims = claimsOf();

    expect(claims.vc.expirationDate).toBe('2027-01-01T00:00:00.000Z');
    assertStrictJwtDateInvariant(claims);
  });

  it('omits exp entirely when the credential does not expire', async () => {
    await sign(credential());
    const claims = claimsOf();

    expect('exp' in claims).toBe(false);
    expect(claims.vc.expirationDate).toBeUndefined();
  });

  it('holds the invariant for already-whole-second dates', async () => {
    await sign(credential({ issuanceDate: '2026-07-28T07:30:12Z' }));
    assertStrictJwtDateInvariant(claimsOf());
  });

  it('does not mutate the caller’s credential', async () => {
    const original = credential();
    await sign(original);

    expect(original.issuanceDate).toBe('2026-07-28T07:30:12.345Z');
  });

  describe('vc+sd-jwt key binding', () => {
    let signSdJwt: jest.Mock;

    const signSd = (opts: Record<string, any>) =>
      (service as any).signSdJwtVc(
        credential(),
        { id: 'did:rcw:issuer-1' },
        opts
      );

    beforeEach(() => {
      signSdJwt = jest.fn().mockResolvedValue('signed.sd.jwt');
      service = new CredentialFormatService({ signSdJwt } as any);
    });

    const payloadOf = () => signSdJwt.mock.calls[0][1];

    it('binds by reference (cnf.kid) when the proof used a DID kid', async () => {
      await signSd({
        holderKid: 'did:key:zDnaeholder#zDnaeholder',
        holderJwk: { kty: 'EC' },
      });

      expect(payloadOf().cnf).toEqual({
        kid: 'did:key:zDnaeholder#zDnaeholder',
      });
    });

    it('binds by value (cnf.jwk) for an inline-jwk proof', async () => {
      const holderJwk = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
      await signSd({ holderJwk });

      expect(payloadOf().cnf).toEqual({ jwk: holderJwk });
    });

    it('omits cnf entirely when the proof carried no holder key', async () => {
      await signSd({});

      expect('cnf' in payloadOf()).toBe(false);
    });

    it('includes credentialStatus as a plaintext claim when present', async () => {
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'https://credentials.example.com';
      const status = {
        id: 'did:rcw:list-1#5',
        type: 'RevocationList2020Status',
        revocationListIndex: '5',
        revocationListCredential: 'did:rcw:list-1',
      };
      await (service as any).signSdJwtVc(
        credential({ credentialStatus: status }),
        { id: 'did:rcw:issuer-1' },
        {}
      );

      expect(payloadOf().credentialStatus).toEqual(status);
      expect(signSdJwt.mock.calls[0][2]).not.toContain('credentialStatus');
      delete process.env.CREDENTIAL_SERVICE_BASE_URL;
    });

    it('omits credentialStatus claim when absent', async () => {
      await signSd({});

      expect('credentialStatus' in payloadOf()).toBe(false);
    });

    it('mirrors the status allocation into the IETF status.status_list claim', async () => {
      process.env.CREDENTIAL_SERVICE_BASE_URL =
        'https://credentials.example.com';
      const status = {
        id: 'did:rcw:list-1#5',
        type: 'RevocationList2020Status',
        revocationListIndex: '5',
        revocationListCredential: 'did:rcw:list-1',
      };
      await (service as any).signSdJwtVc(
        credential({ credentialStatus: status }),
        { id: 'did:rcw:issuer-1' },
        {}
      );

      expect(payloadOf().status).toEqual({
        status_list: {
          idx: 5,
          uri: 'https://credentials.example.com/credentials/status-list/did%3Arcw%3Alist-1/token',
        },
      });
      expect(signSdJwt.mock.calls[0][2]).not.toContain('status');
      delete process.env.CREDENTIAL_SERVICE_BASE_URL;
    });

    it('prefers CREDENTIAL_SERVICE_PUBLIC_URL over the internal base URL for the status_list uri', async () => {
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL =
        'https://credentials.example.com';
      const status = {
        id: 'did:rcw:list-1#5',
        type: 'RevocationList2020Status',
        revocationListIndex: '5',
        revocationListCredential: 'did:rcw:list-1',
      };
      await (service as any).signSdJwtVc(
        credential({ credentialStatus: status }),
        { id: 'did:rcw:issuer-1' },
        {}
      );

      expect(payloadOf().status).toEqual({
        status_list: {
          idx: 5,
          uri: 'https://credentials.example.com/credentials/status-list/did%3Arcw%3Alist-1/token',
        },
      });
      delete process.env.CREDENTIAL_SERVICE_BASE_URL;
      delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
    });

    it('omits the status claim when no status entry is embedded', async () => {
      await signSd({});

      expect('status' in payloadOf()).toBe(false);
    });
  });

  it('keeps iss/sub/jti bound to the credential', async () => {
    await sign(credential());
    const claims = claimsOf();

    expect(claims.iss).toBe('did:rcw:issuer-1');
    expect(claims.sub).toBe('did:key:zDnaeholder');
    expect(claims.jti).toBe('urn:uuid:cred-1');
  });
});

describe('CredentialFormatService — signInFormat dispatch', () => {
  const cred = {
    id: 'urn:uuid:cred-1',
    type: ['VerifiableCredential'],
    issuer: { id: 'did:rcw:issuer-1' },
    issuanceDate: '2026-01-01T00:00:00Z',
    credentialSubject: { id: 'did:key:holder' },
  };

  it('routes ldp_vc to signLdp (identityUtilsService.signVC)', async () => {
    const signVC = jest
      .fn()
      .mockResolvedValue({ proof: { type: 'Ed25519Signature2020' } });
    const service = new CredentialFormatService({ signVC } as any);

    const result = await service.signInFormat(
      cred as any,
      'did:rcw:issuer-1',
      'ldp_vc'
    );
    expect(signVC).toHaveBeenCalled();
    expect(result.signed).toHaveProperty('proof');
    expect(result.enveloped).toBeNull();
  });

  it('routes jwt_vc_json to signJwtVc', async () => {
    const signJwt = jest.fn().mockResolvedValue('jwt.value');
    const service = new CredentialFormatService({ signJwt } as any);

    const result = await service.signInFormat(
      cred as any,
      'did:rcw:issuer-1',
      'jwt_vc_json'
    );
    expect(signJwt).toHaveBeenCalled();
    expect(result.enveloped).toBe('jwt.value');
    expect(result.signed).toHaveProperty('@context');
  });

  it('routes vc+sd-jwt to signSdJwtVc', async () => {
    const signSdJwt = jest.fn().mockResolvedValue('sd.jwt');
    const service = new CredentialFormatService({ signSdJwt } as any);

    const result = await service.signInFormat(
      cred as any,
      'did:rcw:issuer-1',
      'vc+sd-jwt'
    );
    expect(signSdJwt).toHaveBeenCalled();
    expect(result.enveloped).toBe('sd.jwt');
  });

  it('vc+sd-jwt (draft-13) sends no typ override and uses the vc+sd-jwt media type', async () => {
    const signSdJwt = jest.fn().mockResolvedValue('sd.jwt');
    const service = new CredentialFormatService({ signSdJwt } as any);

    const result = await service.signInFormat(cred as any, 'did:rcw:issuer-1', 'vc+sd-jwt');

    expect(signSdJwt.mock.calls[0][3]).toEqual({});
    expect((result.signed as any).id).toBe('data:application/vc+sd-jwt,sd.jwt');
  });

  it('dc+sd-jwt signs as SD-JWT VC with typ dc+sd-jwt and the dc+sd-jwt media type', async () => {
    const signSdJwt = jest.fn().mockResolvedValue('sd.jwt');
    const service = new CredentialFormatService({ signSdJwt } as any);

    const result = await service.signInFormat(cred as any, 'did:rcw:issuer-1', 'dc+sd-jwt');

    expect(signSdJwt).toHaveBeenCalledTimes(1);
    expect(signSdJwt.mock.calls[0][3]).toEqual({ typ: 'dc+sd-jwt' });
    expect(result.enveloped).toBe('sd.jwt');
    expect((result.signed as any).id).toBe('data:application/dc+sd-jwt,sd.jwt');
  });

  it('routes mso_mdoc to signMdoc', async () => {
    const signMdoc = jest.fn().mockResolvedValue('mdoc_data');
    const service = new CredentialFormatService({ signMdoc } as any);

    const result = await service.signInFormat(
      cred as any,
      'did:rcw:issuer-1',
      'mso_mdoc',
      {
        docType: 'org.iso.18013.5.1',
        namespaces: { ns: { k: 'v' } },
      }
    );
    expect(signMdoc).toHaveBeenCalled();
    expect(result.enveloped).toBe('mdoc_data');
  });

  it('throws for unsupported format', async () => {
    const service = new CredentialFormatService({} as any);
    await expect(
      service.signInFormat(
        cred as any,
        'did:rcw:issuer-1',
        'unsupported' as any
      )
    ).rejects.toThrow('Unsupported format');
  });

  it('defaults to ldp_vc when format is omitted', async () => {
    const signVC = jest.fn().mockResolvedValue({ proof: {} });
    const service = new CredentialFormatService({ signVC } as any);

    await service.signInFormat(cred as any, 'did:rcw:issuer-1');
    expect(signVC).toHaveBeenCalled();
  });
});

describe('CredentialFormatService — signMdoc validation', () => {
  it('throws when docType is missing', async () => {
    const service = new CredentialFormatService({} as any);
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential'],
      credentialSubject: {},
    };
    await expect(
      service.signInFormat(cred as any, 'did:rcw:issuer', 'mso_mdoc', {
        namespaces: { ns: {} },
      })
    ).rejects.toThrow('mso_mdoc requires docType and namespaces');
  });

  it('throws when namespaces is missing', async () => {
    const service = new CredentialFormatService({} as any);
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential'],
      credentialSubject: {},
    };
    await expect(
      service.signInFormat(cred as any, 'did:rcw:issuer', 'mso_mdoc', {
        docType: 'org.iso.18013.5.1',
      })
    ).rejects.toThrow('mso_mdoc requires docType and namespaces');
  });
});

describe('CredentialFormatService — toEpoch', () => {
  it('returns current epoch when dateStr is undefined', () => {
    const service = new CredentialFormatService({} as any);
    const before = Math.floor(Date.now() / 1000);
    const result = (service as any).toEpoch(undefined);
    const after = Math.floor(Date.now() / 1000);
    expect(result).toBeGreaterThanOrEqual(before);
    expect(result).toBeLessThanOrEqual(after);
  });

  it('converts ISO date string to epoch seconds', () => {
    const service = new CredentialFormatService({} as any);
    const result = (service as any).toEpoch('2026-01-01T00:00:00Z');
    expect(result).toBe(1767225600);
  });

  it('floors to whole seconds', () => {
    const service = new CredentialFormatService({} as any);
    const result = (service as any).toEpoch('2026-01-01T00:00:00.999Z');
    expect(result).toBe(1767225600);
  });

  it('falls back to current time for invalid date string', () => {
    const service = new CredentialFormatService({} as any);
    const before = Math.floor(Date.now() / 1000);
    const result = (service as any).toEpoch('not-a-date');
    const after = Math.floor(Date.now() / 1000);
    expect(result).toBeGreaterThanOrEqual(before);
    expect(result).toBeLessThanOrEqual(after);
  });
});

describe('CredentialFormatService — envelope', () => {
  it('returns W3C VC Data Model 2.0 EnvelopedVerifiableCredential', () => {
    const service = new CredentialFormatService({} as any);
    const result = (service as any).envelope(
      'urn:uuid:cred-1',
      'data:application/vc+jwt,abc'
    );

    expect(result).toEqual({
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      id: 'data:application/vc+jwt,abc',
      type: 'EnvelopedVerifiableCredential',
      credentialId: 'urn:uuid:cred-1',
    });
  });
});

describe('CredentialFormatService — signSdJwtVc disclosable & vct', () => {
  let signSdJwt: jest.Mock;

  beforeEach(() => {
    signSdJwt = jest.fn().mockResolvedValue('sd.jwt');
  });

  const makeService = () => new CredentialFormatService({ signSdJwt } as any);

  it('uses explicit disclosable array when provided', async () => {
    const service = makeService();
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential'],
      issuer: { id: 'did:rcw:issuer' },
      issuanceDate: '2026-01-01T00:00:00Z',
      credentialSubject: { id: 'did:key:h', name: 'Alice', grade: 'A' },
    };

    await (service as any).signSdJwtVc(
      cred,
      { id: 'did:rcw:issuer' },
      { disclosable: ['name'] }
    );
    const disclosable = signSdJwt.mock.calls[0][2];
    expect(disclosable).toEqual(['name']);
  });

  it('defaults disclosable to all subject keys except id', async () => {
    const service = makeService();
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential'],
      issuer: { id: 'did:rcw:issuer' },
      issuanceDate: '2026-01-01T00:00:00Z',
      credentialSubject: { id: 'did:key:h', grade: 'A', programme: 'CS' },
    };

    await (service as any).signSdJwtVc(cred, { id: 'did:rcw:issuer' }, {});
    const disclosable = signSdJwt.mock.calls[0][2];
    expect(disclosable).toEqual(['grade', 'programme']);
  });

  it('uses explicit vct when provided', async () => {
    const service = makeService();
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential', 'AgeCredential'],
      issuer: { id: 'did:rcw:issuer' },
      issuanceDate: '2026-01-01T00:00:00Z',
      credentialSubject: { id: 'did:key:h' },
    };

    await (service as any).signSdJwtVc(
      cred,
      { id: 'did:rcw:issuer' },
      { vct: 'CustomVct' }
    );
    const payload = signSdJwt.mock.calls[0][1];
    expect(payload.vct).toBe('CustomVct');
  });

  it('derives vct from last element of type array', async () => {
    const service = makeService();
    const cred = {
      id: 'urn:uuid:1',
      type: ['VerifiableCredential', 'AgeCredential'],
      issuer: { id: 'did:rcw:issuer' },
      issuanceDate: '2026-01-01T00:00:00Z',
      credentialSubject: { id: 'did:key:h' },
    };

    await (service as any).signSdJwtVc(cred, { id: 'did:rcw:issuer' }, {});
    const payload = signSdJwt.mock.calls[0][1];
    expect(payload.vct).toBe('AgeCredential');
  });

  it('falls back to VerifiableCredential when type is empty', async () => {
    const service = makeService();
    const cred = {
      id: 'urn:uuid:1',
      type: [],
      issuer: { id: 'did:rcw:issuer' },
      issuanceDate: '2026-01-01T00:00:00Z',
      credentialSubject: { id: 'did:key:h' },
    };

    await (service as any).signSdJwtVc(cred, { id: 'did:rcw:issuer' }, {});
    const payload = signSdJwt.mock.calls[0][1];
    expect(payload.vct).toBe('VerifiableCredential');
  });
});

describe('CredentialFormatService — SD-JWT VC status.status_list (IETF Token Status List)', () => {
  let signSdJwt: jest.Mock;
  let service: CredentialFormatService;
  const credential = (over: any = {}) => ({
    id: 'urn:uuid:c1',
    type: ['VerifiableCredential', 'Age'],
    issuer: { id: 'did:rcw:issuer-1' },
    issuanceDate: '2026-07-28T07:30:12.000Z',
    credentialSubject: { id: 'did:key:holder', birthdate: '1990-01-01' },
    ...over,
  });
  const sign = (cred: any, opts: any = {}) => (service as any).signSdJwtVc(cred, { id: 'did:rcw:issuer-1' }, opts);
  const payloadOf = () => signSdJwt.mock.calls[0][1];
  const disclosableOf = () => signSdJwt.mock.calls[0][2];

  beforeEach(() => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
    signSdJwt = jest.fn().mockResolvedValue('a.b.c~');
    service = new CredentialFormatService({ signSdJwt } as any);
  });
  afterEach(() => {
    delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
    delete process.env.CREDENTIAL_SERVICE_BASE_URL;
  });

  it('carries status.status_list = { idx, uri } with the token URL of the allocated list', async () => {
    await sign(credential(), { statusList: { listId: 'did:rcw:list-7', index: 4172 } });
    expect(payloadOf().status).toEqual({
      status_list: { idx: 4172, uri: 'https://issuer.example/credentials/status-list/did%3Arcw%3Alist-7/token' },
    });
  });

  it('is plaintext, never selectively disclosable', async () => {
    await sign(credential(), { statusList: { listId: 'did:rcw:list-7', index: 1 } });
    expect(disclosableOf()).not.toContain('status');
    expect(payloadOf().status).toBeDefined();
  });

  it('uses the internal list id, not the (possibly URL) address inside the W3C entry', async () => {
    const cred = credential({ credentialStatus: { statusListCredential: 'https://x.example/l/did%3Arcw%3Alist-7', statusListIndex: '9' } });
    await sign(cred, { statusList: { listId: 'did:rcw:list-7', index: 9 } });
    expect(payloadOf().status.status_list.uri).toBe('https://issuer.example/credentials/status-list/did%3Arcw%3Alist-7/token');
  });

  it('with no explicit position, the fallback reads the REVOCATION entry even when a suspension entry comes first', async () => {
    const entries = [
      { statusPurpose: 'suspension', statusListCredential: 'https://x.example/l/did%3Arcw%3Asus', statusListIndex: '4' },
      { statusPurpose: 'revocation', statusListCredential: 'https://x.example/l/did%3Arcw%3Arev', statusListIndex: '9' },
    ];
    await sign(credential({ credentialStatus: entries }));
    expect(payloadOf().status.status_list.idx).toBe(9);
    expect(payloadOf().credentialStatus).toEqual(entries);
  });

  it('a subject claim called "status" is refused when a status reference is being added (it would replace it)', async () => {
    const cred = credential({ credentialSubject: { id: 'did:key:holder', status: 'enrolled' } });
    await expect(sign(cred, { statusList: { listId: 'did:rcw:list-7', index: 2 } })).rejects.toThrow(
      'reserved claim name(s) for an SD-JWT VC: status'
    );
    expect(signSdJwt).not.toHaveBeenCalled();
  });

  it('a subject field called "status" is fine when no status reference is added', async () => {
    const cred = credential({ credentialSubject: { id: 'did:key:holder', status: 'enrolled' } });
    await sign(cred);
    expect(payloadOf().status).toBe('enrolled');
  });

  it.each(['iss', 'jti', 'vct', 'iat', '_sd', 'cnf'])('a subject claim called %s cannot replace the issuer\'s own claim', async (name) => {
    const cred = credential({ credentialSubject: { id: 'did:key:holder', [name]: 'x' } });
    await expect(sign(cred, { holderJwk: { kty: 'EC' } })).rejects.toThrow(name);
  });

  it('a subject claim called credentialStatus is refused when a W3C status entry is present', async () => {
    const cred = credential({
      credentialStatus: { type: 'BitstringStatusListEntry' },
      credentialSubject: { id: 'did:key:holder', credentialStatus: 'x' },
    });
    await expect(sign(cred)).rejects.toThrow('credentialStatus');
  });

  it('ordinary subject claims are untouched', async () => {
    await sign(credential(), { statusList: { listId: 'did:rcw:l', index: 1 } });
    expect(payloadOf().birthdate).toBe('1990-01-01');
  });

  it('falls back to the internal service address when no public URL is set', async () => {
    delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
    process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
    await sign(credential(), { statusList: { listId: 'did:rcw:l', index: 0 } });
    expect(payloadOf().status.status_list.uri).toBe('http://credential:3000/credentials/status-list/did%3Arcw%3Al/token');
  });

  it('idx 0 is a valid position', async () => {
    await sign(credential(), { statusList: { listId: 'did:rcw:l', index: 0 } });
    expect(payloadOf().status.status_list.idx).toBe(0);
  });

  it('no status claim when no list position was allocated (status feature off, or mdoc)', async () => {
    await sign(credential());
    expect(payloadOf().status).toBeUndefined();
  });

  it('keeps the W3C credentialStatus claim as well (SD-JWTs from before still verify)', async () => {
    const entry = { type: 'BitstringStatusListEntry', statusListIndex: '5' };
    await sign(credential({ credentialStatus: entry }), { statusList: { listId: 'did:rcw:l', index: 5 } });
    expect(payloadOf().credentialStatus).toEqual(entry);
    expect(payloadOf().status).toBeDefined();
  });

  it('a VC 2.0 shaped credential (validFrom) still gets its iat', async () => {
    await sign(credential({ issuanceDate: undefined, validFrom: '2026-07-28T07:30:12.000Z' }));
    expect(payloadOf().iat).toBe(Math.floor(Date.parse('2026-07-28T07:30:12.000Z') / 1000));
  });
});

describe('CredentialFormatService — jwt_vc_json with a VC 2.0 credential', () => {
  let signJwt: jest.Mock;
  let service: CredentialFormatService;
  const sign = (credential: any) => (service as any).signJwtVc(credential, { id: 'did:rcw:issuer-1' });
  const claims = () => signJwt.mock.calls[0][1];
  const v2 = (over: any = {}) => ({
    '@context': ['https://www.w3.org/ns/credentials/v2'],
    id: 'urn:uuid:c1',
    type: ['VerifiableCredential'],
    issuer: { id: 'did:rcw:issuer-1' },
    validFrom: '2026-07-28T07:30:12.345Z',
    credentialSubject: { id: 'did:key:holder' },
    ...over,
  });

  beforeEach(() => {
    signJwt = jest.fn().mockResolvedValue('signed.jwt.value');
    service = new CredentialFormatService({ signJwt } as any);
  });

  it('nbf comes from validFrom and the vc keeps validFrom (not issuanceDate), in whole seconds', async () => {
    await sign(v2());
    expect(claims().nbf).toBe(Math.floor(Date.parse('2026-07-28T07:30:12.345Z') / 1000));
    expect(Date.parse(claims().vc.validFrom) / 1000).toBe(claims().nbf);
    expect(claims().vc.issuanceDate).toBeUndefined();
  });

  it('exp comes from validUntil and the vc keeps validUntil', async () => {
    await sign(v2({ validUntil: '2031-01-01T00:00:00.500Z' }));
    expect(claims().exp).toBe(Math.floor(Date.parse('2031-01-01T00:00:00.500Z') / 1000));
    expect(Date.parse(claims().vc.validUntil) / 1000).toBe(claims().exp);
    expect(claims().vc.expirationDate).toBeUndefined();
  });

  it('no exp when there is no validUntil', async () => {
    await sign(v2());
    expect(claims().exp).toBeUndefined();
  });

  it('VC 1.1 credentials are unchanged: issuanceDate / expirationDate', async () => {
    await sign({ id: 'x', type: ['VerifiableCredential'], issuer: { id: 'did:i' }, issuanceDate: '2026-07-28T07:30:12.345Z', expirationDate: '2031-01-01T00:00:00.000Z', credentialSubject: { id: 'did:s' } });
    expect(claims().vc.issuanceDate).toBeDefined();
    expect(claims().vc.expirationDate).toBeDefined();
    expect(claims().vc.validFrom).toBeUndefined();
  });
});


describe('CredentialFormatService — signSdJwtVc expiry', () => {
  const sign = async (overrides: Record<string, any>) => {
    const signSdJwt = jest.fn().mockResolvedValue('sd.jwt');
    await (new CredentialFormatService({ signSdJwt } as any) as any).signSdJwtVc(
      {
        id: 'urn:uuid:1',
        type: ['VerifiableCredential'],
        issuer: { id: 'did:rcw:issuer' },
        credentialSubject: { id: 'did:key:h', name: 'Alice' },
        ...overrides,
      },
      { id: 'did:rcw:issuer' },
      {}
    );
    return signSdJwt.mock.calls[0][1];
  };

  it('exp comes from expirationDate (VC 1.1)', async () => {
    const payload = await sign({ issuanceDate: '2026-01-01T00:00:00Z', expirationDate: '2027-01-01T00:00:00Z' });
    expect(payload.exp).toBe(Date.parse('2027-01-01T00:00:00Z') / 1000);
  });

  it('exp comes from validUntil (VC 2.0): a credential with only validUntil still expires', async () => {
    const payload = await sign({ validFrom: '2026-01-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' });
    expect(payload.exp).toBe(Date.parse('2027-01-01T00:00:00Z') / 1000);
    expect(payload.iat).toBe(Date.parse('2026-01-01T00:00:00Z') / 1000);
  });

  it('no exp when the credential has no end date', async () => {
    const payload = await sign({ validFrom: '2026-01-01T00:00:00Z' });
    expect('exp' in payload).toBe(false);
  });
});
