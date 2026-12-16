// A holder can reveal more than the query asked for. The matcher used to build
// its result from the requested paths alone, so the surplus was dropped and the
// presentation answered normally — the relying party never saw it and no decision
// could turn on it, but the values had already left the wallet and reached this
// service. "The verifier never receives it" was therefore true of the relying
// party and not of the protocol boundary.
//
// These assertions are about which of those two guarantees the service makes.
// oid4vp.service.ts transitively imports @auth0/mdl for the mso_mdoc path,
// whose cose-kit dependency uses a Node "imports" subpath jest cannot resolve.
// Stubbed the same way oid4vp.service.spec.ts does — nothing here goes near
// mdoc, and the alternative is pulling the whole COSE/CBOR chain into a test
// about SD-JWT disclosures.
jest.mock('@auth0/mdl', () => ({ Verifier: class {} }), { virtual: true });
jest.mock('@auth0/mdl/lib/cbor', () => ({ cborEncode: jest.fn(), DataItem: {} }), {
  virtual: true,
});

import * as crypto from 'crypto';
import { DcqlService } from './dcql.service';
import { Oid4vpService } from './oid4vp.service';
import { loadConfig } from '../config/configuration';

describe('rejecting disclosures the request did not ask for', () => {
  const dcql = new DcqlService();

  it('is opt-in, so upgrading an existing deployment does not start refusing presentations', () => {
    const saved = process.env.REJECT_UNREQUESTED_DISCLOSURES;
    try {
      delete process.env.REJECT_UNREQUESTED_DISCLOSURES;
      expect(loadConfig().rejectUnrequestedDisclosures).toBe(false);
      process.env.REJECT_UNREQUESTED_DISCLOSURES = 'true';
      expect(loadConfig().rejectUnrequestedDisclosures).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.REJECT_UNREQUESTED_DISCLOSURES;
      else process.env.REJECT_UNREQUESTED_DISCLOSURES = saved;
    }
  });

  const QUERY = {
    credentials: [
      {
        id: 'school_cred',
        format: 'vc+sd-jwt',
        meta: { vct_values: ['https://issuer.example/school/vct/school-record-credential'] },
        claims: [{ path: ['learnerId'] }, { path: ['completionStatus'] }],
      },
    ],
  };

  /** What extractCredentials() hands the matcher for an SD-JWT presentation (top-level claims only). */
  const presented = (names: string[]) => [
    {
      types: ['VerifiableCredential'],
      vct: 'https://issuer.example/school/vct/school-record-credential',
      format: 'vc+sd-jwt',
      // The merged view: registered claims from the signed payload plus the
      // disclosed values. Deliberately includes iss/iat/cnf, because comparing
      // THIS against the query would refuse every presentation ever made.
      claims: {
        iss: 'did:web:issuer.example:school',
        iat: 1756700000,
        cnf: { jwk: {} },
        vct: 'https://issuer.example/school/vct/school-record-credential',
        learnerId: 'EDU-L-006733',
        completionStatus: 'COMPLETED',
        percentage: 72,
      },
      disclosedNames: names.map((name) => [name]),
    },
  ];

  it('accepts a presentation that discloses exactly what was asked for', () => {
    const result = dcql.evaluate(QUERY, presented(['learnerId', 'completionStatus']), {
      rejectUnrequestedDisclosures: true,
    });
    expect(result.satisfied).toBe(true);
    expect(result.matched.school_cred).toEqual({
      learnerId: 'EDU-L-006733',
      completionStatus: 'COMPLETED',
    });
  });

  it('refuses one that discloses a claim the request did not ask for', () => {
    const result = dcql.evaluate(
      QUERY,
      presented(['learnerId', 'completionStatus', 'percentage']),
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.satisfied).toBe(false);
    expect(result.reason).toContain('did not ask for');
    expect(result.reason).toContain('percentage');
  });

  it('names the surplus claims but never their values', () => {
    // The reason reaches the relying party. Echoing the value would disclose the
    // very thing the refusal exists to withhold.
    const result = dcql.evaluate(
      QUERY,
      presented(['learnerId', 'completionStatus', 'percentage']),
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.reason).not.toContain('72');
  });

  it('lists the surplus claims alphabetically, whatever their case', () => {
    // A plain sort() orders by UTF-16 code unit, which puts every capitalised
    // name before every lower-case one.
    const result = dcql.evaluate(
      QUERY,
      presented(['learnerId', 'completionStatus', 'zipCode', 'Address']),
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.reason).toMatch(/: Address, zipCode$/);
    const mixed = dcql.evaluate(QUERY, presented(['learnerId', 'completionStatus', 'Zone', 'age']), {
      rejectUnrequestedDisclosures: true,
    });
    expect(mixed.reason).toMatch(/: age, Zone$/);
  });

  it('does not fault the registered claims that ride along in every SD-JWT', () => {
    // iss, iat, cnf and vct are in `claims` but are not disclosures. An earlier
    // shape of this check compared the whole claim object and refused everything.
    const result = dcql.evaluate(QUERY, presented(['learnerId', 'completionStatus']), {
      rejectUnrequestedDisclosures: true,
    });
    expect(result.satisfied).toBe(true);
  });

  it('drops the surplus instead of refusing when the flag is off', () => {
    // The previous behaviour, kept reachable for interop debugging against a
    // wallet that over-discloses.
    const result = dcql.evaluate(
      QUERY,
      presented(['learnerId', 'completionStatus', 'percentage']),
      { rejectUnrequestedDisclosures: false },
    );
    expect(result.satisfied).toBe(true);
    expect(result.matched.school_cred).not.toHaveProperty('percentage');
  });

  it('allows anything when the query names no claims, because nothing can exceed it', () => {
    const wholeCredential = {
      credentials: [
        {
          id: 'school_cred',
          format: 'vc+sd-jwt',
          meta: { vct_values: ['https://issuer.example/school/vct/school-record-credential'] },
        },
      ],
    };
    const result = dcql.evaluate(
      wholeCredential,
      presented(['learnerId', 'completionStatus', 'percentage']),
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.satisfied).toBe(true);
  });

  it('is not applied to a format that has no selective disclosure', () => {
    // An ldp_vc carries all of its claims by construction; the holder chose
    // nothing, so there is nothing to refuse them for.
    const ldpQuery = {
      credentials: [
        {
          id: 'c',
          format: 'ldp_vc',
          meta: { type_values: [['VerifiableCredential']] },
          claims: [{ path: ['credentialSubject', 'learnerId'] }],
        },
      ],
    };
    const result = dcql.evaluate(
      ldpQuery,
      [
        {
          types: ['VerifiableCredential'],
          format: 'ldp_vc',
          claims: { learnerId: 'EDU-L-006733', percentage: 72 },
        },
      ],
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.satisfied).toBe(true);
  });

  it('accepts a nested claim disclosed as its top-level object', () => {
    // A request for ["address","city"] is satisfied by disclosing `address`.
    // Comparing the full dotted path would refuse a correct presentation.
    const nested = {
      credentials: [
        {
          id: 'c',
          format: 'vc+sd-jwt',
          meta: { vct_values: ['v'] },
          claims: [{ path: ['address', 'city'] }],
        },
      ],
    };
    const result = dcql.evaluate(
      nested,
      [
        {
          types: ['VerifiableCredential'],
          vct: 'v',
          format: 'vc+sd-jwt',
          claims: { iss: 'did:web:x', address: { city: 'Bengaluru' } },
          disclosedNames: [['address']],
        },
      ],
      { rejectUnrequestedDisclosures: true },
    );
    expect(result.satisfied).toBe(true);
    expect(result.matched.c).toEqual({ 'address.city': 'Bengaluru' });
  });

  // The check above is only as good as the value it is given, and the first
  // build of this feature got that wrong: extractCredentials() populated
  // disclosedNames, the matcher consumed it, and the ONE place that connects
  // them — the multi-credential keyed vp_token branch every Education
  // presentation takes — did not pass it on. Every test in this file still
  // passed, because they all hand the matcher a fixture written by hand.
  //
  // So this one builds an SD-JWT the way a wallet does, runs it through the real
  // extractCredentials(), and feeds THAT to the matcher. No fixture in the
  // middle.
  describe('driven by what extractCredentials actually produces', () => {
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');

    /** An SD-JWT+KB presentation, in the wire shape identity-service emits. */
    const sdJwt = (disclosures: Array<[string, unknown]>) => {
      const encoded = disclosures.map(([name, value]) => b64(['salt', name, value]));
      return [
        `${b64({ alg: 'ES256', typ: 'vc+sd-jwt' })}.${b64({
          iss: 'did:web:issuer.example:school',
          iat: 1756700000,
          sub: 'did:key:holder',
          vct: 'https://issuer.example/school/vct/school-record-credential',
          cnf: { jwk: {} },
          _sd: encoded.map((d) => crypto.createHash('sha256').update(d, 'ascii').digest().toString('base64url')),
          _sd_alg: 'sha-256',
        })}.signature`,
        ...encoded,
        // The trailing Key Binding JWT, which is not a disclosure and must not
        // be counted as one.
        `${b64({ alg: 'ES256', typ: 'kb+jwt' })}.${b64({ nonce: 'n', aud: 'a' })}.signature`,
      ].join('~');
    };

    const extract = (presentation: string) => {
      const service: any = Object.create(Oid4vpService.prototype);
      const [parsed] = service.extractCredentials({ verifiableCredential: [presentation] });
      return {
        types: parsed.types,
        vct: parsed.vct,
        format: 'vc+sd-jwt',
        claims: parsed.claims,
        disclosedNames: parsed.disclosedNames,
      };
    };

    it('reads the disclosed names off the wire and not out of the payload', () => {
      const parsed = extract(
        sdJwt([
          ['learnerId', 'EDU-L-006733'],
          ['completionStatus', 'COMPLETED'],
        ]),
      );
      expect(parsed.disclosedNames).toEqual([['learnerId'], ['completionStatus']]);
      // Not the registered claims, and not the Key Binding JWT.
      expect(parsed.disclosedNames).not.toContainEqual(['iss']);
      expect(parsed.disclosedNames).not.toContainEqual(['nonce']);
    });

    it('accepts exactly what was asked for, end to end', () => {
      const result = dcql.evaluate(
        QUERY,
        [
          extract(
            sdJwt([
              ['learnerId', 'EDU-L-006733'],
              ['completionStatus', 'COMPLETED'],
            ]),
          ),
        ],
        { rejectUnrequestedDisclosures: true },
      );
      expect(result.satisfied).toBe(true);
    });

    it('refuses a surplus disclosure, end to end', () => {
      const result = dcql.evaluate(
        QUERY,
        [
          extract(
            sdJwt([
              ['learnerId', 'EDU-L-006733'],
              ['completionStatus', 'COMPLETED'],
              ['percentage', 7250],
            ]),
          ),
        ],
        { rejectUnrequestedDisclosures: true },
      );
      expect(result.satisfied).toBe(false);
      expect(result.reason).toContain('percentage');
      expect(result.reason).not.toContain('7250');
    });
  });

  // Issuers other than RC hide claims inside objects and arrays (RFC 9901 Section 6).
  describe('nested and array disclosures, driven by extractCredentials', () => {
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const digest = (d: string) => crypto.createHash('sha256').update(d, 'ascii').digest().toString('base64url');
    const city = b64(['s1', 'city', 'Pune']);
    const zip = b64(['s2', 'zip', '411001']);
    const inEl = b64(['s3', 'IN']);
    const usEl = b64(['s4', 'US']);
    const payload = {
      iss: 'did:web:issuer.example',
      vct: 'v',
      address: { country: 'IN', _sd: [digest(city), digest(zip)] },
      nationalities: [{ '...': digest(inEl) }, { '...': digest(usEl) }],
      _sd_alg: 'sha-256',
    };
    const extract = (...disclosures: string[]) => {
      const service: any = Object.create(Oid4vpService.prototype);
      const presentation = [`${b64({ alg: 'ES256', typ: 'vc+sd-jwt' })}.${b64(payload)}.signature`, ...disclosures, ''].join('~');
      const [parsed] = service.extractCredentials({ verifiableCredential: [presentation] });
      return { types: parsed.types, vct: parsed.vct, format: 'vc+sd-jwt', claims: parsed.claims, disclosedNames: parsed.disclosedNames };
    };
    const query = (...paths: Array<Array<string | number>>) => ({
      credentials: [{ id: 'c', format: 'vc+sd-jwt', meta: { vct_values: ['v'] }, claims: paths.map((path) => ({ path })) }],
    });

    it('rebuilds nested and array claims and drops undisclosed array elements', () => {
      const parsed = extract(city, inEl);
      expect(parsed.claims).toEqual({ iss: 'did:web:issuer.example', vct: 'v', address: { country: 'IN', city: 'Pune' }, nationalities: ['IN'] });
      expect(parsed.disclosedNames).toEqual([['address', 'city'], ['nationalities', 0]]);
    });

    it('follows each digest once, so repeated references cannot make the walk exponential', () => {
      // Each level references the level below twice. Followed every time, 40 levels
      // would mean about 2^40 steps; followed once, it is 40.
      const chain: string[] = [];
      let ref: string | undefined;
      for (let i = 0; i < 40; i++) {
        const d = b64([`r${i}`, ref ? [{ '...': ref }, { '...': ref }] : 'leaf']);
        chain.push(d);
        ref = digest(d);
      }
      const service: any = Object.create(Oid4vpService.prototype);
      const started = Date.now();
      const { disclosedNames } = service.revealSdJwtClaims({ list: [{ '...': ref }, { '...': ref }] }, chain);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(disclosedNames).toHaveLength(40);
    });

    it('lists disclosed paths in the order the holder sent them', () => {
      expect(extract(inEl, city).disclosedNames).toEqual([['nationalities', 0], ['address', 'city']]);
    });

    it('matches a request for a claim inside an object', () => {
      const result = dcql.evaluate(query(['address', 'city']), [extract(city)], { rejectUnrequestedDisclosures: true });
      expect(result.satisfied).toBe(true);
      expect(result.matched.c).toEqual({ 'address.city': 'Pune' });
    });

    it('refuses a sibling claim inside the same object that was not asked for', () => {
      const result = dcql.evaluate(query(['address', 'city']), [extract(city, zip)], { rejectUnrequestedDisclosures: true });
      expect(result.satisfied).toBe(false);
      expect(result.reason).toMatch(/did not ask for: address\.zip$/);
      expect(result.reason).not.toContain('411001');
    });

    it('accepts claims inside an object when the whole object was asked for', () => {
      const result = dcql.evaluate(query(['address']), [extract(city, zip)], { rejectUnrequestedDisclosures: true });
      expect(result.satisfied).toBe(true);
    });

    it('accepts array elements when the array was asked for', () => {
      const result = dcql.evaluate(query(['nationalities']), [extract(inEl, usEl)], { rejectUnrequestedDisclosures: true });
      expect(result.satisfied).toBe(true);
      expect(result.matched.c).toEqual({ nationalities: ['IN', 'US'] });
    });

    it('refuses an array element when only another claim was asked for', () => {
      const result = dcql.evaluate(query(['address', 'city']), [extract(city, inEl)], { rejectUnrequestedDisclosures: true });
      expect(result.satisfied).toBe(false);
      expect(result.reason).toMatch(/did not ask for: nationalities\.0$/);
    });

    it('does not mistake a top-level claim named "address.city" for the nested address.city', () => {
      // Dot-joined, both paths read "address.city", so the literal one passed as requested.
      const literal = b64(['s5', 'address.city', 'Mumbai']);
      const nestedCity = b64(['s6', 'city', 'Pune']);
      const presentation = [
        `${b64({ alg: 'ES256', typ: 'vc+sd-jwt' })}.${b64({
          iss: 'did:web:issuer.example',
          vct: 'v',
          address: { _sd: [digest(nestedCity)] },
          _sd: [digest(literal)],
          _sd_alg: 'sha-256',
        })}.signature`,
        nestedCity,
        literal,
        '',
      ].join('~');
      const service: any = Object.create(Oid4vpService.prototype);
      const [parsed] = service.extractCredentials({ verifiableCredential: [presentation] });
      expect(parsed.disclosedNames).toEqual([['address', 'city'], ['address.city']]);

      const result = dcql.evaluate(
        query(['address', 'city']),
        [{ types: parsed.types, vct: parsed.vct, format: 'vc+sd-jwt', claims: parsed.claims, disclosedNames: parsed.disclosedNames }],
        { rejectUnrequestedDisclosures: true },
      );
      expect(result.satisfied).toBe(false);
      expect(result.reason).toMatch(/did not ask for: address\.city$/);
      expect(result.reason).not.toContain('Mumbai');
    });
  });
});
