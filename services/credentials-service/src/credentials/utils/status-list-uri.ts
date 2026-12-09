const trimSlash = (s: string) => {
  let end = s.length;
  while (end > 0 && s[end - 1] === '/') end--;
  return s.slice(0, end);
};

export function publicServiceUrl(): string {
  return trimSlash(
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL || process.env.CREDENTIAL_SERVICE_BASE_URL || ''
  );
}

export function statusListBaseUrl(): string {
  const explicit = trimSlash(process.env.STATUS_LIST_BASE_URL || '');
  if (explicit) return explicit;
  const base = process.env.CREDENTIAL_SERVICE_PUBLIC_URL ? publicServiceUrl() : '';
  return base ? `${base}/credentials/status-list` : '';
}

export function statusListTokenUri(statusListCredential: string): string {
  const base = publicServiceUrl();
  if (!base) {
    throw new Error(
      'CREDENTIAL_SERVICE_PUBLIC_URL (or CREDENTIAL_SERVICE_BASE_URL) must be set to build the status list token uri'
    );
  }
  return `${base}/credentials/status-list/${encodeURIComponent(statusListCredential)}/token`;
}

const isHttpAddress = (ref: string) => /^https?:\/\//i.test(ref);

const decodeId = (segment: string): string | null => {
  try {
    return segment ? decodeURIComponent(segment) : null;
  } catch {
    return null;
  }
};

// The id of a status list from the address signed into a credential. The id identifies the list,
// so the host and any base path in front of it do not matter (they change when the public URL does).
export function listIdFromAddress(ref: string): string | null {
  if (!isHttpAddress(ref)) return ref;
  try {
    const segments = new URL(ref).pathname.split('/').filter(Boolean);
    return decodeId(segments[segments.length - 1] ?? '');
  } catch {
    return null;
  }
}

export function listIdFromTokenUri(uri: string): string | null {
  try {
    const match = /\/credentials\/status-list\/([^/]+)\/token\/?$/.exec(new URL(uri).pathname);
    return match ? decodeId(match[1]) : null;
  } catch {
    return null;
  }
}

// True when an address is an http(s) address outside this service's own, so a list that is
// not found there can be reported as hosted elsewhere.
export function isForeignListAddress(ref: string, kind: 'list' | 'token'): boolean {
  if (!isHttpAddress(ref)) return false;
  const own = kind === 'token' ? `${publicServiceUrl()}/credentials/status-list/` : `${statusListBaseUrl()}/`;
  return !ref.startsWith(own);
}
