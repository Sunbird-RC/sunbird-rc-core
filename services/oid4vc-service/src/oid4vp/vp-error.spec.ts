import { classifyMdocFailures } from './vp-error';

// The check names are the ones @auth0/mdl's Verifier reports through onCheck.
describe('classifyMdocFailures', () => {
  it.each([
    ['The MSO must be valid at the time of verification', 'EXPIRED'],
    ['The MSO signed date must be within the validity period of the certificate', 'EXPIRED'],
    ['Device signature must be valid', 'HOLDER_BINDING_FAILED'],
    ['Device MAC must be valid', 'HOLDER_BINDING_FAILED'],
    ['The document is not signed by the device.', 'HOLDER_BINDING_FAILED'],
    ['Device Response must include at least one document.', 'MALFORMED_CREDENTIAL'],
    ['Issuer signature must be valid', 'SIGNATURE_INVALID'],
    ['The calculated digest for ns/age must match the digest in the issuerAuth element', 'SIGNATURE_INVALID'],
  ])('%s -> %s', (check, code) => {
    expect(classifyMdocFailures([check])).toBe(code);
  });

  it('expiry wins when the issuer signature check failed too', () => {
    expect(
      classifyMdocFailures(['Issuer signature must be valid', 'The MSO must be valid at the time of verification']),
    ).toBe('EXPIRED');
  });
});
