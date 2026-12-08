import { listIdFromTokenUri, publicServiceUrl, statusListBaseUrl, statusListTokenUri } from './status-list-uri';
import { StatusListService } from './status-list.service';

const KEYS = ['CREDENTIAL_SERVICE_PUBLIC_URL', 'CREDENTIAL_SERVICE_BASE_URL', 'STATUS_LIST_BASE_URL'];

describe('status list addresses', () => {
  beforeEach(() => KEYS.forEach((k) => delete process.env[k]));
  afterAll(() => KEYS.forEach((k) => delete process.env[k]));

  describe('publicServiceUrl', () => {
    it('prefers the public URL over the internal base URL', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
      expect(publicServiceUrl()).toBe('https://issuer.example');
    });

    it('falls back to the base URL, and to empty when neither is set (including an empty public URL)', () => {
      expect(publicServiceUrl()).toBe('');
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = '';
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
      expect(publicServiceUrl()).toBe('http://credential:3000');
    });

    it('drops trailing slashes', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example//';
      expect(publicServiceUrl()).toBe('https://issuer.example');
    });
  });

  describe('statusListBaseUrl (where the W3C lists are published)', () => {
    it('uses STATUS_LIST_BASE_URL when set', () => {
      process.env.STATUS_LIST_BASE_URL = 'https://lists.example/sl/';
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(statusListBaseUrl()).toBe('https://lists.example/sl');
    });

    it('is derived from the public URL otherwise', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(statusListBaseUrl()).toBe('https://issuer.example/credentials/status-list');
    });

    it('is empty with only the internal base URL: an internal address is not baked into signed credentials', () => {
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
      expect(statusListBaseUrl()).toBe('');
    });

    it('is empty when nothing is set (entries then carry the list id)', () => {
      expect(statusListBaseUrl()).toBe('');
    });
  });

  describe('token URI', () => {
    it('is the public URL + /credentials/status-list/<id>/token (the same path as pull request 386)', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(statusListTokenUri('did:rcw:abc')).toBe('https://issuer.example/credentials/status-list/did%3Arcw%3Aabc/token');
    });

    it('uses the internal base URL when that is all there is (an SD-JWT needs some address)', () => {
      process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';
      expect(statusListTokenUri('did:rcw:abc')).toBe('http://credential:3000/credentials/status-list/did%3Arcw%3Aabc/token');
    });

    it('listIdFromTokenUri inverts it, also for a percent-encoded id', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(listIdFromTokenUri(statusListTokenUri('did:rcw:abc'))).toBe('did:rcw:abc');
      expect(listIdFromTokenUri('https://issuer.example/credentials/status-list/did%3Arcw%3Aabc/token')).toBe('did:rcw:abc');
    });

    it.each([
      ['another host', 'https://other.example/credentials/status-list/did%3Arcw%3Aabc/token'],
      ['a different path', 'https://issuer.example/credentials/other/did:rcw:abc/token'],
      ['no /token suffix', 'https://issuer.example/credentials/status-list/did:rcw:abc'],
      ['an empty id', 'https://issuer.example/credentials/status-list//token'],
      ['a prefix lookalike', 'https://issuer.example.evil.com/credentials/status-list/did%3Arcw%3Aabc/token'],
    ])('listIdFromTokenUri refuses %s', (_name, uri) => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(listIdFromTokenUri(uri)).toBeNull();
    });

    it('listIdFromTokenUri refuses everything when no base URL is configured', () => {
      expect(listIdFromTokenUri('/credentials/status-list/did%3Arcw%3Aabc/token')).toBeNull();
    });
  });

  describe('W3C list references through StatusListService', () => {
    const service = () => new StatusListService({} as any, {} as any, {} as any);

    it('with a public URL the entry points at a fetchable address and resolves back to the local list', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      const s = service();
      const entry = s.buildCredentialStatus('did:rcw:list-1', 7);
      expect(entry.statusListCredential).toBe('https://issuer.example/credentials/status-list/did%3Arcw%3Alist-1');
      expect(s.localListId(entry.statusListCredential)).toBe('did:rcw:list-1');
    });

    it('a list on another host is not local', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(service().localListId('https://other.example/credentials/status-list/did%3Arcw%3Alist-1')).toBeNull();
    });
  });
});

describe('statusListTokenUri', () => {
  const listId = 'did:rcw:list-1';
  const ENV_KEYS = [
    'CREDENTIAL_SERVICE_PUBLIC_URL',
    'CREDENTIAL_SERVICE_BASE_URL',
  ] as const;
  const saved: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      saved[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  it('builds the token URL from CREDENTIAL_SERVICE_PUBLIC_URL when set', () => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL =
      'https://credentials.example.com';
    // The internal Docker address must not leak into the claim's uri.
    process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';

    expect(statusListTokenUri(listId)).toBe(
      'https://credentials.example.com/credentials/status-list/did%3Arcw%3Alist-1/token'
    );
  });

  it('falls back to CREDENTIAL_SERVICE_BASE_URL when the public URL is unset', () => {
    process.env.CREDENTIAL_SERVICE_BASE_URL =
      'https://credentials.example.com';

    expect(statusListTokenUri(listId)).toBe(
      'https://credentials.example.com/credentials/status-list/did%3Arcw%3Alist-1/token'
    );
  });

  it('falls back to CREDENTIAL_SERVICE_BASE_URL when the public URL is empty', () => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL = '';
    process.env.CREDENTIAL_SERVICE_BASE_URL = 'http://credential:3000';

    expect(statusListTokenUri(listId)).toBe(
      'http://credential:3000/credentials/status-list/did%3Arcw%3Alist-1/token'
    );
  });

  it('percent-encodes the list id so it stays a single path segment', () => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://c.example.com';

    expect(statusListTokenUri('a/b?c')).toBe(
      'https://c.example.com/credentials/status-list/a%2Fb%3Fc/token'
    );
  });

  it('throws instead of emitting undefined/... when no base URL is set', () => {
    expect(() => statusListTokenUri(listId)).toThrow(
      /CREDENTIAL_SERVICE_PUBLIC_URL/
    );
  });
});
