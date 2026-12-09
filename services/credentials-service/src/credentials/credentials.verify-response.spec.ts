import { VCStatus } from '@prisma/client';
import { CredentialsService } from './credentials.service';

// The Java registry reads every value in checks[0] as text and returns false unless it is "OK"
// (SignatureV2ServiceImpl.verify). It also requires a top-level status, when present, to be ISSUED.
const registryVerified = (r: any): boolean => {
  let verified = true;
  if ('status' in r && r.status !== undefined) verified = r.status === 'ISSUED';
  for (const check of r.checks ?? []) {
    for (const value of Object.values(check)) {
      if (String(value).toLowerCase() !== 'ok') verified = false;
    }
  }
  return verified;
};

const service = new (CredentialsService as any)({}, {}, {}, {}, {}, {}) as any;

const st = (status: string, accepted: boolean, details: any[], warnings: string[] = []) => ({
  status,
  accepted,
  details,
  warnings,
});

describe('verify response: what existing clients read', () => {
  const cases: Array<[string, VCStatus | undefined, ReturnType<typeof st>, boolean]> = [
    ['status checked and fine', VCStatus.ISSUED, st('OK', true, [{ purpose: 'revocation', result: 'OK' }]), true],
    ['revoked', VCStatus.REVOKED, st('FAILED', false, [{ purpose: 'revocation', result: 'FAILED', reason: 'REVOKED' }]), false],
    ['suspended', VCStatus.SUSPENDED, st('FAILED', false, [{ purpose: 'suspension', result: 'FAILED', reason: 'SUSPENDED' }]), false],
    [
      'no status entry, accepted with a warning',
      undefined,
      st('NOT_CHECKED', true, [{ purpose: 'revocation', result: 'NOT_CHECKED', reason: 'NO_STATUS_ENTRY' }], ['status not checked: NO_STATUS_ENTRY']),
      true,
    ],
    [
      'declared status that could not be checked, rejected by the policy',
      undefined,
      st('NOT_CHECKED', false, [{ purpose: 'revocation', result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' }], ['status not checked: STATUS_RETRIEVAL_ERROR']),
      false,
    ],
  ];

  it.each(cases)('%s: every value in checks[0] is the string OK or NOK', (_name, dbStatus, status) => {
    const res = service.buildVerifyResult(dbStatus, status, true, 'OK', 'OK');
    for (const [key, value] of Object.entries(res.checks[0])) {
      expect(['OK', 'NOK']).toContain(value);
      expect(typeof value).toBe('string');
      expect(key).not.toMatch(/^(statusAccepted|statusDetails)$/);
    }
  });

  it.each(cases)('%s: the registry rule reaches the same verdict as `verified`', (_name, dbStatus, status, expected) => {
    const res = service.buildVerifyResult(dbStatus, status, true, 'OK', 'OK');
    expect(res.verified).toBe(expected);
    expect(registryVerified(res)).toBe(expected);
  });

  it('a bad signature, an expired credential and a credential not valid yet are rejected by the registry rule too', () => {
    const ok = st('OK', true, [{ purpose: 'revocation', result: 'OK' }]);
    expect(registryVerified(service.buildVerifyResult(VCStatus.ISSUED, ok, false, 'OK', 'OK'))).toBe(false);
    expect(registryVerified(service.buildVerifyResult(VCStatus.ISSUED, ok, true, 'NOK', 'OK'))).toBe(false);
    expect(registryVerified(service.buildVerifyResult(VCStatus.ISSUED, ok, true, 'OK', 'NOK'))).toBe(false);
  });

  it('keeps the v2.1.1 fields in place and puts the status detail next to checks, not inside it', () => {
    const res = service.buildVerifyResult(VCStatus.ISSUED, st('OK', true, [{ purpose: 'revocation', result: 'OK' }]), true, 'OK', 'OK', { replay: 'OK' });
    expect(res.status).toBe('ISSUED');
    expect(res.checks[0]).toMatchObject({ proof: 'OK', expired: 'OK', revoked: 'OK', replay: 'OK', statusPolicy: 'OK' });
    expect(res.statusCheck).toEqual({ result: 'OK', accepted: true, details: [{ purpose: 'revocation', result: 'OK' }] });
  });

  it('the result and the policy decision stay separate: the same NOT_CHECKED result can be accepted or rejected', () => {
    const accepted = service.buildVerifyResult(undefined, st('NOT_CHECKED', true, []), true, 'OK', 'OK');
    const rejected = service.buildVerifyResult(undefined, st('NOT_CHECKED', false, []), true, 'OK', 'OK');
    expect(accepted.statusCheck.result).toBe('NOT_CHECKED');
    expect(rejected.statusCheck.result).toBe('NOT_CHECKED');
    expect(accepted.checks[0].statusPolicy).toBe('OK');
    expect(rejected.checks[0].statusPolicy).toBe('NOK');
  });
});
