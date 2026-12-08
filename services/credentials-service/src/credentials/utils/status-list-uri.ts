// Public addresses of status lists. One place, so a credential's entry, the
// list's own id and the token's `sub` can never drift apart.

const trimSlash = (s: string) => s.replace(/\/+$/, '');

// Public base URL of this service, reachable by external verifiers.
// CREDENTIAL_SERVICE_BASE_URL is only a fallback: in the Docker deployment it
// is the internal address (http://credential:3000).
export function publicServiceUrl(): string {
  return trimSlash(
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL || process.env.CREDENTIAL_SERVICE_BASE_URL || ''
  );
}

// Where W3C status list credentials are published. STATUS_LIST_BASE_URL wins;
// otherwise it is derived from the public service URL. Empty when neither is
// set (entries then carry the list id and only this service can resolve them).
export function statusListBaseUrl(): string {
  const explicit = trimSlash(process.env.STATUS_LIST_BASE_URL || '');
  if (explicit) return explicit;
  const base = process.env.CREDENTIAL_SERVICE_PUBLIC_URL ? publicServiceUrl() : '';
  return base ? `${base}/credentials/status-list` : '';
}

// IETF Token Status List token URL of a list (draft-ietf-oauth-status-list).
// SD-JWT `status.status_list.uri` points here, and the token uses the same URL
// as its `sub`.
export function statusListTokenUri(statusListCredential: string): string {
  const base = publicServiceUrl();
  if (!base) {
    // A uri signed into a credential cannot be corrected later, so refuse to
    // build one rather than emit a relative or `undefined/...` address.
    throw new Error(
      'CREDENTIAL_SERVICE_PUBLIC_URL (or CREDENTIAL_SERVICE_BASE_URL) must be set to build the status list token uri'
    );
  }
  return `${base}/credentials/status-list/${encodeURIComponent(statusListCredential)}/token`;
}

// Inverse of statusListTokenUri: the local list id, or null for any other address.
export function listIdFromTokenUri(uri: string): string | null {
  const base = publicServiceUrl();
  const prefix = `${base}/credentials/status-list/`;
  if (!base || !uri.startsWith(prefix) || !uri.endsWith('/token')) return null;
  const id = uri.slice(prefix.length, -'/token'.length);
  return id ? decodeURIComponent(id) : null;
}
