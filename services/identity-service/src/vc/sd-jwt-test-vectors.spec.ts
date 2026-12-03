import * as fs from 'fs';
import * as path from 'path';
import { JwtSignerService } from './jwt.service';
import { PrismaService } from '../utils/prisma.service';
import { DidService } from '../did/did.service';
import { SigningService } from '../keys/signing.service';
import { KeyRegistryService } from '../keys/key-registry.service';

// JSON, not a .ts module, so the RFC vectors stay out of the build.
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'testing', 'sd-jwt-test-vectors.json'), 'utf8'));

// Conformance against the RFC 9901 (SD-JWT) examples, verified with the RFC's issuer key (Appendix A.5).
describe('SD-JWT test vectors (RFC 9901)', () => {
  const issuerDid = 'did:example:rfc9901-issuer';
  let service: JwtSignerService;

  beforeEach(() => {
    const didService = {
      resolveDID: jest.fn().mockResolvedValue({
        id: issuerDid,
        verificationMethod: [{ id: `${issuerDid}#key-1`, type: 'JsonWebKey2020', controller: issuerDid, publicKeyJwk: V.issuerPublicJwk }],
      }),
    };
    // Verification resolves keys through the DID only; signing and the key registry are unused.
    service = new JwtSignerService(
      {} as PrismaService,
      didService as unknown as DidService,
      {} as SigningService,
      {} as KeyRegistryService,
    );
  });

  it.each(V.vectors.map((v: any) => [v.id, v]))('%s', async (_id: string, v: any) => {
    const result = await service.verifySdJwt(v.sdJwt, issuerDid, v.keyBinding);
    expect(result).toEqual({ verified: true, claims: v.expectedClaims });
  });
});
