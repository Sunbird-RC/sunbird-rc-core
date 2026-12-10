// Stable, machine-readable failure reasons for a VP transaction.
export const VP_ERROR_CODES = [
  'SIGNATURE_INVALID',
  'EXPIRED',
  'NOT_YET_VALID',
  'REVOKED',
  'STATUS_UNVERIFIED',
  'HOLDER_BINDING_FAILED',
  'NONCE_MISMATCH',
  'CLAIMS_NOT_SATISFIED',
  'MALFORMED_CREDENTIAL',
  'ISSUER_KEY_UNRESOLVED',
  'UNSUPPORTED_PROOF',
  'UNSUPPORTED_FORMAT',
  'PRESENTATION_DECLINED',
] as const;
export type VpErrorCode = (typeof VP_ERROR_CODES)[number];

export class VpError extends Error {
  constructor(
    readonly code: VpErrorCode,
    message: string,
    name?: string,
    readonly detail?: string,
  ) {
    super(message);
    if (name) this.name = name;
  }
}

// The wallet's own words (e.g. `error_description` of an access_denied) are untrusted input:
// keep plain text only, on one line, capped. Returns undefined when nothing usable is left.
export function cleanDescription(value: unknown, max = 200): string | undefined {
  if (typeof value !== 'string') return undefined;
  const text = Array.from(value)
    .map((ch) => {
      const c = ch.codePointAt(0) ?? 0;
      return c < 32 || (c >= 127 && c <= 159) ? ' ' : ch;
    })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, max) : undefined;
}

// Tags a foreign error (jose, identity client, ...) with a code without
// changing its text.
export function withCode(e: any, code: VpErrorCode): VpError {
  return e instanceof VpError ? e : new VpError(code, e?.message ?? String(e), e?.name);
}
