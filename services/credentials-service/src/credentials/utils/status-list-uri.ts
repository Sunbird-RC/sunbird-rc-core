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

export function listIdFromTokenUri(uri: string): string | null {
  const base = publicServiceUrl();
  const prefix = `${base}/credentials/status-list/`;
  if (!base || !uri.startsWith(prefix) || !uri.endsWith('/token')) return null;
  const id = uri.slice(prefix.length, -'/token'.length);
  return id ? decodeURIComponent(id) : null;
}
