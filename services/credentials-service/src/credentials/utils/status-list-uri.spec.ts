import {
  isForeignListAddress,
  listIdFromAddress,
  listIdFromTokenUri,
  publicServiceUrl,
  statusListBaseUrl,
  statusListTokenUri,
} from './status-list-uri';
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
      ['an earlier public URL over http', 'http://old.example/credentials/status-list/did%3Arcw%3Aabc/token'],
      ['a base path in front', 'https://issuer.example/api/credentials/status-list/did%3Arcw%3Aabc/token'],
      ['a trailing slash', 'https://issuer.example/credentials/status-list/did%3Arcw%3Aabc/token/'],
    ])('listIdFromTokenUri finds the id behind %s: the host does not matter', (_name, uri) => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(listIdFromTokenUri(uri)).toBe('did:rcw:abc');
    });

    it.each([
      ['a different path', 'https://issuer.example/credentials/other/did:rcw:abc/token'],
      ['no /token suffix', 'https://issuer.example/credentials/status-list/did:rcw:abc'],
      ['an empty id', 'https://issuer.example/credentials/status-list//token'],
      ['a relative address', '/credentials/status-list/did%3Arcw%3Aabc/token'],
      ['a malformed escape', 'https://issuer.example/credentials/status-list/%E0%A4%A/token'],
      ['not an address at all', 'not a uri'],
    ])('listIdFromTokenUri refuses %s', (_name, uri) => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(listIdFromTokenUri(uri)).toBeNull();
    });

    it('listIdFromTokenUri does not need a base URL to be configured', () => {
      expect(listIdFromTokenUri('https://anywhere.example/credentials/status-list/did%3Arcw%3Aabc/token')).toBe('did:rcw:abc');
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

    it('a list address on another host is found by its id: the host does not matter', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(service().localListId('https://other.example/credentials/status-list/did%3Arcw%3Alist-1')).toBe('did:rcw:list-1');
    });
  });

  describe('listIdFromAddress', () => {
    it.each([
      ['a bare id', 'did:rcw:abc', 'did:rcw:abc'],
      ['an encoded id under any host', 'https://a.example/credentials/status-list/did%3Arcw%3Aabc', 'did:rcw:abc'],
      ['a custom base path', 'https://cdn.example/lists/v2/did%3Arcw%3Aabc', 'did:rcw:abc'],
      ['a trailing slash', 'https://a.example/x/did%3Arcw%3Aabc/', 'did:rcw:abc'],
      ['a query string', 'https://a.example/x/did%3Arcw%3Aabc?cache=1', 'did:rcw:abc'],
      ['an encoded slash inside the id', 'https://a.example/x/a%2Fb', 'a/b'],
    ])('%s', (_name, ref, id) => {
      expect(listIdFromAddress(ref)).toBe(id);
    });

    it.each([['no path', 'https://a.example'], ['a malformed escape', 'https://a.example/x/%E0%A4%A']])('refuses %s', (_name, ref) => {
      expect(listIdFromAddress(ref)).toBeNull();
    });
  });

  describe('isForeignListAddress', () => {
    afterEach(() => delete process.env.STATUS_LIST_BASE_URL);

    it('a bare id is never foreign', () => {
      expect(isForeignListAddress('did:rcw:abc', 'list')).toBe(false);
    });

    it('an address under the list base URL is ours, any other host is foreign', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(isForeignListAddress('https://issuer.example/credentials/status-list/x', 'list')).toBe(false);
      expect(isForeignListAddress('https://other.example/credentials/status-list/x', 'list')).toBe(true);
      expect(isForeignListAddress('https://issuer.example.evil.com/credentials/status-list/x', 'list')).toBe(true);
    });

    it('a token address under the public URL is ours, any other host is foreign', () => {
      process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
      expect(isForeignListAddress('https://issuer.example/credentials/status-list/x/token', 'token')).toBe(false);
      expect(isForeignListAddress('https://other.example/credentials/status-list/x/token', 'token')).toBe(true);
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
