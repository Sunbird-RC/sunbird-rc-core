import { verifyMdocPresentation } from './mdoc-presentation.util';

const verify = jest.fn();
jest.mock('@auth0/mdl', () => ({ Verifier: jest.fn().mockImplementation(() => ({ verify })) }));

// Makes @auth0/mdl report the given check names as FAILED, as its onCheck callback does.
const failing = (...checks: string[]) =>
  verify.mockImplementation(async (_bytes: Buffer, opts: any) => {
    checks.forEach((check) => opts.onCheck({ status: 'FAILED', check }));
    return { documents: [] };
  });

const run = () => verifyMdocPresentation('AAAA', Buffer.from('t'));

describe('verifyMdocPresentation failure codes', () => {
  beforeEach(() => verify.mockReset());

  it.each([
    ['The MSO must be valid at the time of verification', 'EXPIRED'],
    ['The MSO signed date must be within the validity period of the certificate', 'EXPIRED'],
    ['Device signature must be valid', 'HOLDER_BINDING_FAILED'],
    ['Device MAC must be valid', 'HOLDER_BINDING_FAILED'],
    ['Device Response must include at least one document.', 'MALFORMED_CREDENTIAL'],
    ['Issuer signature must be valid', 'SIGNATURE_INVALID'],
    ['The calculated digest for ns/age must match the digest in the issuerAuth element', 'SIGNATURE_INVALID'],
  ])('%s -> %s', async (check, code) => {
    failing(check);
    expect(await run()).toMatchObject({ verified: false, code, error: check });
  });

  it('expiry wins when the signature check failed too', async () => {
    failing('Issuer signature must be valid', 'The MSO must be valid at the time of verification');
    expect((await run()).code).toBe('EXPIRED');
  });

  it('an unparseable DeviceResponse is MALFORMED_CREDENTIAL', async () => {
    verify.mockRejectedValue(new Error('cbor: unexpected end'));
    expect(await run()).toMatchObject({ verified: false, code: 'MALFORMED_CREDENTIAL' });
  });

  it('no failures -> verified, no code', async () => {
    verify.mockResolvedValue({ documents: [] });
    expect(await run()).toEqual({ verified: true, documents: [] });
  });
});
