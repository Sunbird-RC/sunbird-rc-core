import { createServer, Server } from 'node:http';
import * as jose from 'jose';
import { TokenService } from './token.service';

// Any OpenID Connect provider, not only Keycloak: the issuer is configured as a
// plain URL and its keys are found through standard discovery
// (`/.well-known/openid-configuration` → `jwks_uri`), so nothing here may depend
// on Keycloak's `/realms/<realm>/protocol/openid-connect/certs` layout.
describe('TokenService with a generic OIDC provider', () => {
  const ORIGINAL_ENV = process.env;
  let server: Server;
  let base: string;
  let signKey: jose.KeyLike;
  let discoveryHits = 0;

  beforeAll(async () => {
    const pair = await jose.generateKeyPair('RS256');
    signKey = pair.privateKey;
    const jwk = { ...(await jose.exportJWK(pair.publicKey)), kid: 'idp-1', alg: 'RS256', use: 'sig' };
    server = createServer((req, res) => {
      if (
        req.url === '/tenant-a/.well-known/openid-configuration' ||
        req.url === '/realms/tenant-a/.well-known/openid-configuration'
      ) {
        discoveryHits += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ issuer: `${base}/tenant-a`, jwks_uri: `${base}/keys/tenant-a.json` }));
        return;
      }
      if (req.url === '/keys/tenant-a.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ keys: [jwk] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    for (const k of Object.keys(process.env)) if (k.startsWith('KEYCLOAK_') || k.startsWith('OIDC_')) delete process.env[k];
    process.env.PUBLIC_URL = 'https://issuer.example';
    process.env.ISSUER_DID = 'did:web:issuer.example:authority';
    process.env.OIDC_ISSUER = `${base}/tenant-a`;
    process.env.OIDC_SUBJECT_CLAIM = 'citizen_id';
    discoveryHits = 0;
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  const identity = { verifyJwt: jest.fn().mockResolvedValue({ verified: false }), generateDID: jest.fn() };
  const makeService = () => new TokenService(identity as any);

  const mint = (claims: Record<string, unknown>, iss = `${base}/tenant-a`) =>
    new jose.SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'idp-1' })
      .setIssuer(iss)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(signKey);

  it('accepts a token from the configured issuer, finding its keys through discovery', async () => {
    const token = await mint({ citizen_id: 'CIT-42' });
    const res = await makeService().validateAccessToken(`Bearer ${token}`);
    expect(res.source).toBe('keycloak');
    expect(res.subjectId).toBe('CIT-42');
    expect(discoveryHits).toBe(1);
  });

  it('uses OIDC_JWKS_URI directly when set, without discovery', async () => {
    process.env.OIDC_JWKS_URI = `${base}/keys/tenant-a.json`;
    const token = await mint({ citizen_id: 'CIT-42' });
    await expect(makeService().validateAccessToken(`Bearer ${token}`)).resolves.toMatchObject({ subjectId: 'CIT-42' });
    expect(discoveryHits).toBe(0);
  });

  it('reads discovery at the in-cluster address when the public one is not reachable', async () => {
    delete process.env.OIDC_ISSUER;
    process.env.KEYCLOAK_PUBLIC_URL = 'http://keycloak.invalid';
    process.env.KEYCLOAK_INTERNAL_URL = base;
    process.env.KEYCLOAK_REALM = 'tenant-a';

    const doc = await (makeService() as any).discovery();

    expect(doc.jwks_uri).toBe(`${base}/keys/tenant-a.json`);
    expect(discoveryHits).toBe(1);
  });

  it('reads roles from a configurable claim path', async () => {
    process.env.OIDC_ROLES_CLAIM = 'resource_access.issuer-portal.roles';
    const token = await mint({ citizen_id: 'CIT-42', resource_access: { 'issuer-portal': { roles: ['issuer-staff'] } } });
    const res = await makeService().validateAccessToken(`Bearer ${token}`);
    expect(res.roles).toEqual(['issuer-staff']);
  });

  it('reads a top-level roles claim, as many providers send it', async () => {
    process.env.OIDC_ROLES_CLAIM = 'roles';
    const token = await mint({ citizen_id: 'CIT-42', roles: ['issuer-staff'] });
    expect((await makeService().validateAccessToken(`Bearer ${token}`)).roles).toEqual(['issuer-staff']);
  });

  it('advertises the configured issuer first in authorization_servers', () => {
    expect(makeService().authorizationServers()).toEqual([`${base}/tenant-a`, 'https://issuer.example']);
  });

  it('does not accept a token from another issuer at the same provider', async () => {
    const token = await mint({ citizen_id: 'CIT-42' }, `${base}/tenant-b`);
    await expect(makeService().validateAccessToken(`Bearer ${token}`)).rejects.toThrow('Invalid access token');
  });
});
