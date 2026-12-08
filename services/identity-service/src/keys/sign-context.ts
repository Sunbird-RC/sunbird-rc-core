import { ForbiddenException } from '@nestjs/common';

export type SignPurpose = 'ldp_vc' | 'jwt' | 'mdoc' | 'x509';

export interface SignContext {
  actor?: string;      // who asked (JWT sub / preferred_username)
  authority?: string;  // which authority the caller acts for (claim named by AUTHORITY_CLAIM)
}

// AuthGuard puts the verified JWT payload on request.user.
export function signContextFrom(request: any): SignContext {
  const user = request?.user;
  const claim = process.env.AUTHORITY_CLAIM || 'authority';
  return {
    actor: user?.sub ?? user?.preferred_username,
    authority: authorityFrom(user?.[claim], claim),
  };
}

// A string, or a single-item array as Keycloak maps claims. Any other value is refused when authority is enforced
// and ignored otherwise.
function authorityFrom(value: unknown, claim: string): string | undefined {
  const single = Array.isArray(value) && value.length === 1 ? value[0] : value;
  if (typeof single === 'string' && single.trim()) return single.trim();
  if (value == null || value === '' || (Array.isArray(value) && value.length === 0)) return undefined;
  if ((process.env.ENFORCE_KEY_AUTHORITY ?? '').trim() === 'true') {
    throw new ForbiddenException(`Token claim '${claim}' must be a single string`);
  }
  return undefined;
}
