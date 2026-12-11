import { cborEncode, DataItem } from '@auth0/mdl/lib/cbor';
import { Verifier } from '@auth0/mdl';
import type { VpErrorCode } from './vp-error';

// OID4VP's mdoc profile (ISO/IEC 18013-7 Annex B) SessionTranscript: a
// Tag-24-wrapped CBOR array
// [null, null, [mdocGeneratedNonce, clientId, responseUri, verifierGeneratedNonce]] —
// byte-identical to what @auth0/mdl's own DeviceResponse.usingSessionTranscriptForOID4VP()
// builds on the wallet side, using the same cborEncode/DataItem utilities.
//
// A real encrypted-response (direct_post.jwt) OID4VP-mdoc flow carries
// mdocGeneratedNonce in the JWE `apu` header; this deployment uses plain
// (unencrypted) direct_post like the other 3 formats, so there's no such
// channel. The wallet instead sends it explicitly as `mdoc_generated_nonce`
// in the /vp/response body, and that same value is used here to reconstruct
// byte-identical transcript bytes — a deliberate, documented simplification
// for this deployment's convention, not a full ISO 18013-7 Annex B profile.
export function buildSessionTranscript(
  mdocGeneratedNonce: string,
  clientId: string,
  responseUri: string,
  verifierGeneratedNonce: string,
): Buffer {
  return cborEncode(
    DataItem.fromData([null, null, [mdocGeneratedNonce, clientId, responseUri, verifierGeneratedNonce]]),
  );
}

export interface MdocPresentationResult {
  verified: boolean;
  documents: Array<{
    docType: string;
    claims: Record<string, Record<string, any>>;
    // MSO validityInfo (ISO-8601). Already enforced by Verifier.verify().
    validFrom?: string;
    validUntil?: string;
  }>;
  error?: string;
  // Why it failed, when the failed @auth0/mdl checks say.
  code?: VpErrorCode;
}

// Failed @auth0/mdl check names -> a stable code. Validity first, as for the other
// formats: an expired MSO is the reason the holder can act on.
function classifyMdocFailures(checks: string[]): VpErrorCode {
  const has = (re: RegExp) => checks.some((c) => re.test(c));
  if (has(/must be valid at the time of verification|within the validity period/i)) return 'EXPIRED';
  // The device signature/MAC covers the session transcript, so a wrong nonce,
  // client_id or response_uri fails here too.
  if (has(/^Device (signature|MAC) must be valid|not signed by the device|Device Auth must contain/i)) {
    return 'HOLDER_BINDING_FAILED';
  }
  if (has(/^Device Response must include/i)) return 'MALFORMED_CREDENTIAL';
  return 'SIGNATURE_INVALID';
}

// Verifies a CBOR DeviceResponse (base64url-encoded vp_token) — issuer
// signature, per-item digests, AND device signature/binding against the
// given SessionTranscript, all via @auth0/mdl's own Verifier. Public-key-only
// (issuer cert + device key, both embedded in the credential/response), so
// this runs directly here rather than round-tripping to identity-service —
// consistent with how holder-JWT verification already happens inline in
// oid4vp.service.ts, with identity-service reserved for private-key
// (signing) operations only.
export async function verifyMdocPresentation(
  deviceResponseBase64url: string,
  sessionTranscriptBytes: Buffer,
): Promise<MdocPresentationResult> {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(deviceResponseBase64url, 'base64url');
  } catch (err) {
    return { verified: false, documents: [], error: `Malformed DeviceResponse: ${err}`, code: 'MALFORMED_CREDENTIAL' };
  }
  const failures: any[] = [];
  const onCheck = (result: any) => {
    if (result.status === 'FAILED') failures.push(result);
  };
  const verifier: any = new Verifier([]);
  let parsed: any;
  try {
    parsed = await verifier.verify(bytes, {
      encodedSessionTranscript: sessionTranscriptBytes,
      disableCertificateChainValidation: true,
      onCheck,
    });
  } catch (err) {
    return { verified: false, documents: [], error: `${err}`, code: 'MALFORMED_CREDENTIAL' };
  }
  if (failures.length) {
    const names: string[] = failures.map((f: any) => String(f.check));
    return { verified: false, documents: [], error: names.join('; '), code: classifyMdocFailures(names) };
  }
  const documents = (parsed.documents || []).map((doc: any) => {
    const claims: Record<string, Record<string, any>> = {};
    for (const ns of doc.issuerSignedNameSpaces) {
      claims[ns] = doc.getIssuerNameSpace(ns);
    }
    const validity = doc.issuerSigned?.issuerAuth?.decodedPayload?.validityInfo;
    return {
      docType: doc.docType,
      claims,
      validFrom: validity?.validFrom?.toISOString?.(),
      validUntil: validity?.validUntil?.toISOString?.(),
    };
  });
  return { verified: true, documents };
}
