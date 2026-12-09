import {
  BadRequestException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaClient, VCStatus, VerifiableCredentials } from '@prisma/client';
import { GetCredentialsBySubjectOrIssuer } from './dto/getCredentialsBySubjectOrIssuer.dto';
import { IssueCredentialDTO } from './dto/issue-credential.dto';
import { RENDER_OUTPUT } from './enums/renderOutput.enum';
import { JwtCredentialSubject } from 'src/app.interface';
import { SchemaUtilsSerivce } from './utils/schema.utils.service';
import { IdentityUtilsService } from './utils/identity.utils.service';
import { RenderingUtilsService } from './utils/rendering.utils.service';
import { CredentialFormatService } from './utils/credential-format.service';
import { StatusListService } from './utils/status-list.service';
import { CredentialFormat } from './dto/issue-credential.dto';
import * as jsigs from 'jsonld-signatures';
import * as jsonld from 'jsonld';
import { DOCUMENTS } from './documents';
import { RSAKeyPair } from 'crypto-ld';
const AssertionProofPurpose = jsigs.purposes.AssertionProofPurpose;
import {
  W3CCredential, Verifiable, DIDDocument,
  Proof, VerificationMethod
 } from 'vc.types';
import { SignResult } from './utils/credential-format.service';
import { RevocationListDTO } from './dto/revocaiton-list.dto';
import { resolveSelfContainedDidToJwk } from './utils/self-contained-did.util';
import { verifyJsonWebSignature2020 } from './utils/jws2020.util';

// Stable, machine-readable reason attached to a verify error body. Only set
// where the cause is known; absent means "unclassified" (callers must not
// infer anything from the free-text `message`).
export type VerifyErrorCode =
  | 'MALFORMED_CREDENTIAL'
  | 'SIGNATURE_INVALID'
  | 'ISSUER_KEY_UNRESOLVED'
  | 'UNSUPPORTED_PROOF';

export interface VerifyErrorBody {
  message: string;
  code?: VerifyErrorCode;
}

class VerifyError extends Error {
  constructor(message: string, readonly code: VerifyErrorCode) {
    super(message);
  }
}

@Injectable()
export class CredentialsService {
  map = {
    Ed25519VerificationKey2020: null,
    JsonWebKey2020: null,
    Ed25519Signature2020: null,
    Ed25519VerificationKey2018: null,
    Ed25519Signature2018: null,
    RsaVerificationKey2018: null,
    RsaSignature2018: null,
    DataIntegrityProof: null,
    ecdsaRdfc2019: null,
    eddsaRdfc2022: null,
    vc: null
  };
  documents: object
  // Status-list embedding is opt-in so the default ldp_vc path stays
  // byte-for-byte identical to today (regression requirement).
  private statusListEnabled = process.env.STATUS_LIST_ENABLED === 'true';

  constructor(
    private readonly prisma: PrismaClient,
    private readonly identityUtilsService: IdentityUtilsService,
    private readonly renderingUtilsService: RenderingUtilsService,
    private readonly schemaUtilsService: SchemaUtilsSerivce,
    private readonly credentialFormatService: CredentialFormatService,
    private readonly statusListService: StatusListService
  ) {
    this.init();
  }

  async init() {
    const vc = await import('@digitalbazaar/vc');
    const {Ed25519VerificationKey2020} = await import('@digitalbazaar/ed25519-verification-key-2020');
    const {Ed25519Signature2020} = await import('@digitalbazaar/ed25519-signature-2020');
    const {Ed25519VerificationKey2018} = await import('@digitalbazaar/ed25519-verification-key-2018');
    const {Ed25519Signature2018} = await import('@digitalbazaar/ed25519-signature-2018');
    this.map.Ed25519VerificationKey2020 = Ed25519VerificationKey2020;
    this.map.JsonWebKey2020 = Ed25519VerificationKey2020;
    this.map.Ed25519Signature2020 = Ed25519Signature2020;
    this.map.Ed25519VerificationKey2018 = Ed25519VerificationKey2018;
    this.map.Ed25519Signature2018 = Ed25519Signature2018;
    this.map.RsaSignature2018 = jsigs.suites.RsaSignature2018;
    this.map.RsaVerificationKey2018 = RSAKeyPair;
    const {DataIntegrityProof} = await import('@digitalbazaar/data-integrity');
    const {cryptosuite: ecdsaRdfc2019} = await import('@digitalbazaar/ecdsa-rdfc-2019-cryptosuite');
    const {cryptosuite: eddsaRdfc2022} = await import('@digitalbazaar/eddsa-rdfc-2022-cryptosuite');
    this.map.DataIntegrityProof = DataIntegrityProof;
    this.map.ecdsaRdfc2019 = ecdsaRdfc2019;
    this.map.eddsaRdfc2022 = eddsaRdfc2022;
    this.map.vc = vc;
  }

  private logger = new Logger(CredentialsService.name);

  async getCredentials(
    tags: ReadonlyArray<string>,
    page = 1,
    limit = 20
  ): Promise<ReadonlyArray<W3CCredential>> {
    const credentials = await this.prisma.verifiableCredentials.findMany({
      where: {
        tags: {
          hasSome: [...tags],
        },
      },
      skip: (page - 1) * limit,
      take: limit,
      orderBy: {
        issuanceDate: 'desc',
      },
    });

    if (!credentials) {
      this.logger.error('Error fetching credentials');
      throw new InternalServerErrorException('Error fetching credentials');
    }
    return credentials.map((cred: VerifiableCredentials) => {
      const res = cred.signed;
      delete res['options'];
      res['id'] = cred.id;
      res['subject'] = cred.subject;
      return res as W3CCredential;
    }) as ReadonlyArray<W3CCredential>;
  }

  async getCredentialById(
    id: string,
    templateId: string = null,
    externalTemplate: string = null,
    output: string = 'json' // : Promise<W3CCredential>
  ) {
    const credential = await this.prisma.verifiableCredentials.findUnique({
      where: { id: id },
      select: {
        signed: true,
        subject: true,
      },
    });
    if (!credential) {
      this.logger.error('Credential not found');
      throw new NotFoundException('Credential for the given id not found');
    }
    // formatting the response as per the spec
    const res = credential.signed;
    delete res['options'];
    res['id'] = id;
    res['subject'] = credential.subject;
    let template = null;

    switch (output.toUpperCase()) {
      case RENDER_OUTPUT.QR:
        const QRData = await this.renderingUtilsService.generateQR(
          res as W3CCredential
        );
        return QRData as string;
      case RENDER_OUTPUT.PDF:
        // fetch the template
        // TODO: Add type here
        template = externalTemplate || (await this.schemaUtilsService.getTemplateById(templateId))?.template;
        return this.renderingUtilsService.renderAsPDF(
          res as W3CCredential,
          template
        );
      case RENDER_OUTPUT.HTML:
        template = externalTemplate || (await this.schemaUtilsService.getTemplateById(templateId))?.template;
        return await this.renderingUtilsService.compileHBSTemplate(
          res as W3CCredential,
          template
        );
      case RENDER_OUTPUT.STRING:
        return JSON.stringify(res);
      case RENDER_OUTPUT.JSON:
        return res as W3CCredential;
      default:
        this.logger.error('Output type not supported');
        throw new BadRequestException('Output type not supported');
    }
  }

  async verifyCredential(
    credToVerify: Verifiable<W3CCredential> | string,
    status?: VCStatus,
    options?: { challenge?: string; domain?: string }
  ) {
    // Enveloped formats (jwt_vc_json / vc+sd-jwt) arrive as compact strings.
    if (typeof credToVerify === 'string') {
      return this.verifyEnvelopedCredential(credToVerify, status, options);
    }

    const types = [].concat((credToVerify as any)?.type || []);
    if (types.includes('VerifiablePresentation')) {
      return this.verifyPresentation(credToVerify, options);
    }
    try {
      // calling identity service to verify the issuer DID
      const issuerId = (credToVerify?.issuer?.id || credToVerify?.issuer) as string;
      if (!issuerId || !credToVerify?.proof) {
        throw new VerifyError('credential has no issuer or no proof', 'MALFORMED_CREDENTIAL');
      }
      let did: DIDDocument;
      try {
        did = await this.identityUtilsService.resolveDID(issuerId);
      } catch (e) {
        throw new VerifyError(e?.message ?? 'issuer DID could not be resolved', 'ISSUER_KEY_UNRESOLVED');
      }
      const credVerificationMethod = (credToVerify?.proof || {})[Object.keys(credToVerify?.proof || {})
        .find(d => d.indexOf("verificationMethod") > -1)]

      // VERIFYING THE JWS
      const vm = did.verificationMethod?.find(d => (d.id === credVerificationMethod || d.id === credVerificationMethod?.id));
      if (!vm) {
        throw new VerifyError('issuer verification method not found in DID document', 'ISSUER_KEY_UNRESOLVED');
      }
      // An unsupported proof type, verification method type or cryptosuite is not a bad signature.
      const suite = await this.getSuite(vm, credToVerify?.proof?.type, credToVerify?.proof?.cryptosuite).catch((e) => {
        throw e instanceof NotFoundException ? new VerifyError(e.message, 'UNSUPPORTED_PROOF') : e;
      });
      let results;
      if(credToVerify?.proof?.type === "RsaSignature2018") {
        this.map.vc._checkCredential({
          credential: credToVerify
        })
        results = await jsigs.verify(credToVerify, {
          purpose: new AssertionProofPurpose(),
          suite: [suite],
          documentLoader: this.getDocumentLoader(did),
          addSuiteContext: true,
          compactProof: false
        });
      } else {
        results = await this.map.vc.verifyCredential({
          credential: credToVerify,
          purpose: new AssertionProofPurpose(),
          suite: [suite],
          documentLoader: this.getDocumentLoader(did),
          checkStatus: async () => ({ verified: true }),
        });
      }
      if(!results?.verified) {
        // Deliberately not logging `results`: it embeds the credential and its claims. Only the
        // library's error message (one line, capped) is logged, so a failure has a reason.
        const why = String(
          (results as any)?.error?.errors?.[0]?.message ??
            (results as any)?.results?.[0]?.error?.message ??
            (results as any)?.error?.message ??
            'unknown reason',
        )
          .replace(/\s+/g, ' ')
          .slice(0, 200);
        this.logger.error(`Credential proof not verified (status: ${status ?? 'none'}): ${why}`);
      }

      // Replay protection (P0.5): only enforced when the caller supplies
      // challenge/domain. When omitted the `replay` check is left out of the
      // response entirely, which is how a caller tells "binding not checked"
      // from "binding OK". Direct callers verifying a stored/issued credential
      // must NOT send challenge/domain: an ldp_vc assertion proof is static
      // (no challenge), so supplying one can only fail.
      const replay = this.checkChallengeDomain(credToVerify?.proof, options);

      // StatusList revocation check (P0.6): consult the bitstring list when the
      // credential carries a credentialStatus and status-list mode is enabled.
      const statusListRevoked = await this.checkStatusList(credToVerify);
      const revoked =
        status === VCStatus.REVOKED || statusListRevoked ? 'NOK' : 'OK';

      const proofOk = !!results?.verified && replay.ok;
      const validity = this.checkValidity(undefined, credToVerify);
      return {
        status: status,
        checks: [
          {
            ...((status || statusListRevoked !== null) && { revoked }),
            expired: validity.expired, // NOK represents expired
            notYetValid: validity.notYetValid, // NOK represents not yet valid
            proof: proofOk ? 'OK' : 'NOK',
            ...(replay.checked && { replay: replay.ok ? 'OK' : 'NOK' }),
          },
        ],
        ...(!results?.verified
          ? { errors: [{ message: 'Proof verification failed', code: 'SIGNATURE_INVALID' }] }
          : {}),
      };
    } catch (e) {
      this.logger.error(`Credential verification error: ${e?.message ?? e}`);
      return {
        errors: [this.toErrorBody(e)],
      };
    }
  }

  // An Error serialises to `{}` over JSON; verify responses carry `{ message, code? }`
  // instead. `code` is set only for our own classified VerifyErrors — never copied
  // from foreign errors (axios/jose carry unrelated `code`s like ECONNREFUSED).
  private toErrorBody(e: any): VerifyErrorBody {
    return {
      message: e?.message ?? String(e),
      ...(e instanceof VerifyError ? { code: e.code } : {}),
    };
  }

  // Clock-skew tolerance (seconds) for exp/nbf/iat and the W3C validity dates.
  // CLOCK_SKEW_SECONDS, default 60, clamped to >= 0. Read per call so a config
  // change (or a test) takes effect without re-instantiating the service.
  private get clockSkewMs(): number {
    const raw = process.env.CLOCK_SKEW_SECONDS;
    const n = raw === undefined || raw === '' ? 60 : Number(raw);
    return Math.max(0, Number.isFinite(n) ? n : 60) * 1000;
  }

  // Folds the OUTER JWT claims (`exp`/`nbf`/`iat`, epoch seconds) and the
  // W3C VC dates (`expirationDate`/`validUntil`, `issuanceDate`/`validFrom`)
  // into one verdict. For jwt_vc_json the VC lives under payload.vc, so the
  // outer claims must be passed separately or they are never read. Either
  // source being out of window fails the check. An unparseable value fails
  // closed (NOK) rather than being silently skipped.
  private checkValidity(outer: any, vc: any): { expired: 'OK' | 'NOK'; notYetValid: 'OK' | 'NOK' } {
    const ms = (v: any, epochSeconds = false): number | undefined =>
      v === undefined || v === null ? undefined : epochSeconds ? Number(v) * 1000 : Date.parse(v);
    const defined = (xs: Array<number | undefined>) => xs.filter((x): x is number => x !== undefined);
    const ends = defined([ms(outer?.exp, true), ms(vc?.expirationDate), ms(vc?.validUntil)]);
    const starts = defined([ms(outer?.nbf, true), ms(outer?.iat, true), ms(vc?.validFrom), ms(vc?.issuanceDate)]);
    const now = Date.now();
    const skew = this.clockSkewMs;
    return {
      expired: ends.some((t) => Number.isNaN(t) || now - skew > t) ? 'NOK' : 'OK',
      notYetValid: starts.some((t) => Number.isNaN(t) || now + skew < t) ? 'NOK' : 'OK',
    };
  }

  // Maps identity-service's free-text verify failure to a stable code. Transport
  // failures from identity.utils ("Error verifying …") are not a verdict on the
  // credential, so they stay unclassified. A verdict with no reason is still a
  // verdict: SIGNATURE_INVALID.
  private classifyIdentityError(message = ''): VerifyErrorCode | undefined {
    if (/^Error verifying (JWT|SD-JWT|mdoc)$/.test(message)) return undefined;
    if (/No kid header or DID given|No verification method matching kid|No JWK verification method/.test(message)) {
      return 'ISSUER_KEY_UNRESOLVED';
    }
    if (/Invalid Compact JWS|Invalid Token or Protected Header|Invalid JWT|Unexpected token|Unexpected end of JSON/i.test(message)) {
      return 'MALFORMED_CREDENTIAL';
    }
    return 'SIGNATURE_INVALID';
  }

  // Verifies enveloped (jwt_vc_json / vc+sd-jwt) credentials by delegating the
  // signature check to identity-service, then applying the same expiry, status,
  // and replay checks as the JSON-LD path.
  //
  // Direct callers (verifying a stored/issued credential) must NOT send
  // challenge/domain: an SD-JWT's key-binding JWT is bound to the nonce/audience
  // of whatever presentation request the holder answered, not to anything the
  // caller knows. Without them the KB-JWT signature is still verified but its
  // nonce/audience are not compared, and `replay` is omitted from the response
  // ("binding not checked"). Only OID4VP-style callers that issued the request
  // pass them, and then `replay` is 'OK'/'NOK'.
  private async verifyEnvelopedCredential(
    compact: string,
    status?: VCStatus,
    options?: { challenge?: string; domain?: string }
  ) {
    try {
      const isSdJwt = compact.includes('~');
      // A compact JWS always has exactly 2 '.' separators; base64url (our
      // mdoc envelope) never contains '.' at all — an unambiguous, cheap
      // shape check without needing the caller to pass the format down.
      const isJwt = !isSdJwt && compact.includes('.');
      const isMdoc = !isSdJwt && !isJwt;
      let verified: boolean;
      let claims: any;
      let identityError: string | undefined;
      let mdocDocType: string | undefined;
      let jwtOuter: any;
      if (isSdJwt) {
        const res = await this.identityUtilsService.verifySdJwt(compact, undefined, {
          nonce: options?.challenge,
          audience: options?.domain,
        });
        verified = res.verified;
        claims = res.claims;
        identityError = res.error;
      } else if (isMdoc) {
        const res = await this.identityUtilsService.verifyMdoc(compact);
        verified = res.verified;
        claims = res.claims;
        identityError = res.error;
        mdocDocType = res.docType;
      } else {
        const res = await this.identityUtilsService.verifyJwt(compact);
        verified = res.verified;
        jwtOuter = res.payload;
        claims = res.payload?.vc || res.payload;
        identityError = res.error;
      }

      // mdoc has no exp/expirationDate concept at this level (validity is
      // its own validityInfo, already checked inside verifyMdoc's digest
      // pass) — treat as valid here rather than misreading namespace claims
      // as JWT-shaped validity fields.
      // jwt_vc_json: `claims` is payload.vc, so the OUTER payload (exp/nbf/iat)
      // is passed separately. SD-JWT claims are the flat payload, so they are
      // their own outer claims (a nested `vc`, if any, is read too).
      const kbFailed = !verified && /KB-JWT|Key Binding|cnf\./i.test(identityError ?? '');
      const validity = isMdoc
        ? { expired: 'OK' as const, notYetValid: 'OK' as const }
        : isSdJwt
          ? this.checkValidity(claims, claims?.vc ?? claims)
          : this.checkValidity(jwtOuter, claims);

      const identityCode = verified ? undefined : this.classifyIdentityError(identityError);
      const credentialStatus = claims?.credentialStatus || claims?.vc?.credentialStatus;
      const statusListRevoked = await this.checkStatusListEntry(credentialStatus);
      const revoked = status === VCStatus.REVOKED || statusListRevoked ? 'NOK' : 'OK';

      return {
        status,
        checks: [
          {
            ...((status || statusListRevoked !== null) && { revoked }),
            expired: validity.expired,
            notYetValid: validity.notYetValid,
            proof: verified ? 'OK' : 'NOK',
            // Key-binding replay result, only when the caller asked for it
            // (SD-JWT + challenge/domain) and it was actually evaluated: 'OK'
            // on success, 'NOK' when the KB-JWT check failed. Omitted = not
            // checked (no challenge, or the issuer signature failed first).
            ...(isSdJwt && !!(options?.challenge || options?.domain) && (verified || kbFailed) && {
              replay: verified ? 'OK' : 'NOK',
            }),
          },
        ],
        ...(mdocDocType ? { docType: mdocDocType } : {}),
        // identity-service's reason (e.g. unknown kid, bad signature) passes
        // through verbatim, with a stable code when it can be classified.
        ...(!verified
          ? {
              errors: [
                {
                  message: identityError || 'Signature verification failed',
                  ...(identityCode ? { code: identityCode } : {}),
                },
              ],
            }
          : {}),
      };
    } catch (e) {
      this.logger.error(`Enveloped credential verification error: ${e?.message ?? e}`);
      return { errors: [this.toErrorBody(e)] };
    }
  }

  // Verifies a full VerifiablePresentation's own holder-binding proof —
  // JsonWebSignature2020, `authentication` purpose, challenge/domain bound
  // to this specific presentation request — NOT any embedded VC's
  // assertion proof (callers verify those separately, per-VC, via the path
  // above; a VP has no `issuer`/`expirationDate` of its own to check).
  //
  // No suite already registered in getSuite() (Ed25519Signature2020/2018,
  // RsaSignature2018) covers JsonWebSignature2020 — see jws2020.util.ts.
  // The holder DID is routinely did:jwk for real wallets (confirmed live
  // against Inji Wallet), resolved locally (self-contained, no registry
  // lookup); falls back to identity-service's resolveDID for other methods
  // (e.g. did:web) the same way the bare-VC path above does.
  private async verifyPresentation(
    vp: any,
    options?: { challenge?: string; domain?: string },
  ) {
    try {
      const proof = vp?.proof || {};
      if (proof.type === 'Ed25519Signature2020') {
        return await this.verifyEd25519Presentation(vp, proof, options);
      }
      if (proof.type !== 'JsonWebSignature2020') {
        throw new Error(`unsupported VP proof type '${proof.type}'`);
      }
      const verificationMethodId: string | undefined =
        typeof proof.verificationMethod === 'string' ? proof.verificationMethod : proof.verificationMethod?.id;
      const holderDid = verificationMethodId?.split('#')[0];

      let publicKeyJwk = resolveSelfContainedDidToJwk(holderDid);
      let did: DIDDocument | undefined;
      if (!publicKeyJwk) {
        did = await this.identityUtilsService.resolveDID(holderDid);
        const vm = did.verificationMethod?.find(
          (d) => d.id === verificationMethodId,
        );
        publicKeyJwk = (vm as any)?.publicKeyJwk;
        if (!publicKeyJwk) throw new Error('holder public key not resolvable');
      }
      // getDocumentLoader's didDoc-self-reference branch (`url === didDoc?.id`)
      // simply never matches when did is undefined (the did:jwk case).
      const documentLoader = this.getDocumentLoader(did);

      const jwsResult = await verifyJsonWebSignature2020(vp, publicKeyJwk, 'authentication', documentLoader, {
        allowMissingPurpose: true,
      });
      if (!jwsResult.verified) {
        this.logger.error(`Presentation proof not verified: ${jwsResult.error ?? 'unknown reason'}`);
      }

      const replay = this.checkChallengeDomain(proof, options);
      const proofOk = jwsResult.verified && replay.ok;

      return {
        checks: [
          {
            proof: proofOk ? 'OK' : 'NOK',
            ...(replay.checked && { replay: replay.ok ? 'OK' : 'NOK' }),
          },
        ],
        ...(!jwsResult.verified
          ? { errors: [{ message: jwsResult.error || 'Proof verification failed', code: 'SIGNATURE_INVALID' }] }
          : {}),
      };
    } catch (e) {
      this.logger.error(`Presentation verification error: ${e?.message ?? e}`);
      return { errors: [this.toErrorBody(e)] };
    }
  }

  // Verifies a VP's own Ed25519Signature2020 proof from a did:jwk holder — what
  // wallets built on the Brazil Inji SDK send (a fresh Ed25519 key per share).
  // The holder's DID document is derived from the did:jwk itself, so the
  // `authentication` relationship the proof purpose checks is the key the DID
  // names and nothing else. Only the VP's proof: embedded credentials are
  // verified separately by the caller, as on the JsonWebSignature2020 path.
  private async verifyEd25519Presentation(
    vp: any,
    proof: any,
    options?: { challenge?: string; domain?: string },
  ) {
    const vmId: string | undefined =
      typeof proof.verificationMethod === 'string' ? proof.verificationMethod : proof.verificationMethod?.id;
    const holderDid = vmId?.split('#')[0];
    const jwk: any = resolveSelfContainedDidToJwk(holderDid);
    if (!jwk || jwk.kty !== 'OKP' || jwk.crv !== 'Ed25519') {
      throw new Error('Ed25519Signature2020 VP must be signed by an Ed25519 did:jwk');
    }
    const vm = { id: vmId, type: 'JsonWebKey2020', controller: holderDid, publicKeyJwk: jwk };
    const didDoc: any = {
      '@context': ['https://www.w3.org/ns/did/v1', 'https://w3id.org/security/suites/jws-2020/v1'],
      id: holderDid,
      verificationMethod: [vm],
      authentication: [vmId],
      assertionMethod: [vmId],
    };
    const suite = await this.getSuite(vm as any, 'Ed25519Signature2020');
    const base = this.getDocumentLoader(didDoc);
    const documentLoader = async (url: string) =>
      url === vmId
        ? { contextUrl: null, documentUrl: url, document: { '@context': 'https://w3id.org/security/suites/jws-2020/v1', ...vm } }
        : base(url);

    // Without caller options the proof's own challenge/domain are used, i.e. the
    // signature is checked and replay is not (existing behaviour for no options).
    const challenge = options?.challenge ?? proof.challenge;
    const domain = options?.domain ?? proof.domain;
    const result = await this.map.vc.verify({
      presentation: vp,
      challenge,
      domain,
      suite,
      documentLoader,
    });
    const verified = Boolean(result?.presentationResult?.verified);
    if (!verified) this.logger.error('Error in verifying presentation: ', result?.presentationResult?.results?.[0]?.error || result?.error);
    const replay = this.checkChallengeDomain(proof, options);
    return {
      checks: [
        {
          proof: verified && replay.ok ? 'OK' : 'NOK',
          ...(replay.checked && { replay: replay.ok ? 'OK' : 'NOK' }),
        },
      ],
    };
  }

  // Compares LD-proof challenge/domain against caller-supplied options.
  // Returns { checked:false } when the caller passes nothing (existing behaviour).
  private checkChallengeDomain(
    proof: any,
    options?: { challenge?: string; domain?: string }
  ): { checked: boolean; ok: boolean } {
    if (!options || (!options.challenge && !options.domain)) {
      return { checked: false, ok: true };
    }
    let ok = true;
    if (options.challenge && proof?.challenge !== options.challenge) ok = false;
    if (options.domain && proof?.domain !== options.domain) ok = false;
    return { checked: true, ok };
  }

  // Returns true/false when a status can be determined, null when there is no
  // credentialStatus to check (so the caller can omit the 'revoked' field).
  private async checkStatusList(cred: any): Promise<boolean | null> {
    return this.checkStatusListEntry(cred?.credentialStatus);
  }

  private async checkStatusListEntry(credentialStatus: any): Promise<boolean | null> {
    if (!this.statusListEnabled || !credentialStatus) return null;
    const listId = credentialStatus.revocationListCredential;
    const index = parseInt(credentialStatus.revocationListIndex, 10);
    if (!listId || isNaN(index)) return null;
    return this.statusListService.isRevoked(listId, index);
  }

  async verifyCredentialById(credId: string) {
    // getting the credential from the db
    const stored =
      (await this.prisma.verifiableCredentials.findUnique({
      where: {
        id: credId,
      },
      select: {
        signed: true,
        status: true,
        format: true,
        enveloped: true,
      },
    })) as { signed: Verifiable<W3CCredential>; status: VCStatus; format?: string; enveloped?: string } | null;

    this.logger.debug('Fetched credntial from db to verify');

    // invalid request in case credential is not found
    if (!stored || (!stored.signed && !stored.enveloped)) {
      this.logger.error('Credential not found');
      throw new NotFoundException({ errors: ['Credential not found'] });
    }
    // Enveloped formats verify from the compact string, not the JSON envelope.
    if (stored.format && stored.format !== 'ldp_vc' && stored.enveloped) {
      return this.verifyCredential(stored.enveloped, stored.status);
    }
    return this.verifyCredential(stored.signed, stored.status);
  }

  async getSuite(verificationMethod: VerificationMethod, signatureType: string, cryptosuite?: string) {
    const supportedSignatures = {
      "Ed25519Signature2020": ["Ed25519VerificationKey2020", "JsonWebKey2020", "Ed25519VerificationKey2018"],
      "Ed25519Signature2018": ["Ed25519VerificationKey2018"],
      "RsaSignature2018": ["RsaVerificationKey2018"],
      "DataIntegrityProof": ["Multikey", "JsonWebKey2020", "Ed25519VerificationKey2020", "Ed25519VerificationKey2018"],
    };
    if(!(signatureType in supportedSignatures)) {
      throw new NotFoundException("Suite for signature type not found");
    }
    if(!supportedSignatures[signatureType].includes(verificationMethod?.type)) {
      throw new NotFoundException("Suite for verification type not found");
    }
    if(signatureType === "DataIntegrityProof") {
      // The verifier reads the public key from the verification method via the document loader.
      if(!this.map.DataIntegrityProof) await this.init();
      const suites = {"ecdsa-rdfc-2019": this.map.ecdsaRdfc2019, "eddsa-rdfc-2022": this.map.eddsaRdfc2022};
      if(!suites[cryptosuite]) throw new NotFoundException(`Cryptosuite '${cryptosuite}' not supported`);
      return new this.map.DataIntegrityProof({cryptosuite: suites[cryptosuite]});
    }
    if(!this.map[verificationMethod?.type]) await this.init();
    if(!this.map[verificationMethod?.type]) throw new NotFoundException("Library not loaded");
    let keyPair = await this.map[verificationMethod?.type].from(verificationMethod);
    return new this.map[signatureType]({key: keyPair});
  }

  getDocumentLoader(didDoc: DIDDocument) {
    return jsigs.extendContextLoader(async url => {
      if(url === didDoc?.id) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: didDoc
        };
      }
      // Verification-method URLs (did:...#key-0); DataIntegrityProof loads these directly.
      const vm = url.includes('#') && (didDoc?.verificationMethod || []).find((v: any) => v.id === url);
      if(vm) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: { '@context': didDoc['@context'], ...vm }
        };
      }
      if(DOCUMENTS[url]) {
        return {
          contextUrl: null,
          documentUrl: url,
          document: DOCUMENTS[url]
        }
      }
      return await jsonld.documentLoaders.node()(url);
    })
  }

  async issueCredential(issueRequest: IssueCredentialDTO) {
    this.logger.debug(`Received issue credential request`);
    const credInReq = issueRequest.credential;
    // VC 2.0 credentials (@context includes https://www.w3.org/ns/credentials/v2)
    // use validFrom/validUntil instead of issuanceDate/expirationDate.
    const isV2Context = [].concat(credInReq['@context'] || []).includes(
      'https://www.w3.org/ns/credentials/v2'
    );
    // check for issuance date
    if (isV2Context) {
      if (!(credInReq as any).validFrom)
        (credInReq as any).validFrom = new Date(Date.now()).toISOString();
    } else if (!credInReq.issuanceDate) {
      credInReq.issuanceDate = new Date(Date.now()).toISOString();
    }
    // Verify the credential with the credential schema using ajv
    // get the credential schema
    const schema = await this.schemaUtilsService.getCredentialSchema(
      issueRequest.credentialSchemaId,
      issueRequest.credentialSchemaVersion
    );
    this.logger.debug('fetched schema');
    const { valid, errors } =
      await this.schemaUtilsService.verifyCredentialSubject(
        credInReq,
        schema.schema
      );
    if (!valid) {
      this.logger.error('Invalid credential schema', errors);
      throw new BadRequestException(errors);
    }
    this.logger.debug('validated schema');
    // generate the DID for credential
    const credDID: ReadonlyArray<DIDDocument> =
      await this.identityUtilsService.generateIdentifier(
        [],
        issueRequest.method
      );
    this.logger.debug('generated DID');
    try {
      credInReq.id = credDID[0].id;
    } catch (err) {
      this.logger.error('Invalid response from generate DID', err);
      throw new InternalServerErrorException('Problem creating DID');
    }

    const format: CredentialFormat = issueRequest.format || 'ldp_vc';
    const issuerId = (credInReq.issuer as any)?.id || (credInReq.issuer as string);

    // Optionally reserve a status-list index and embed credentialStatus
    // BEFORE signing so the proof covers it. Off by default → ldp_vc unchanged.
    let statusListCredential: string | undefined;
    let statusListIndex: number | undefined;
    if (this.statusListEnabled) {
      try {
        const allocation = await this.statusListService.allocateIndex(issuerId);
        statusListCredential = allocation.statusListCredential;
        statusListIndex = allocation.index;
        (credInReq as any).credentialStatus =
          this.statusListService.buildCredentialStatus(statusListCredential, statusListIndex);
      } catch (err) {
        this.logger.error('Error allocating status list index', err);
      }
    }

    // sign the credential in the requested format
    let signResult: SignResult;
    try {
      signResult = await this.credentialFormatService.signInFormat(
        credInReq,
        credInReq.issuer,
        format,
        {
          disclosable: issueRequest.disclosable,
          holderJwk: issueRequest.holderJwk,
          holderKid: issueRequest.holderKid,
          docType: issueRequest.docType,
          namespaces: issueRequest.namespaces,
          vct: issueRequest.vct,
        }
      );
    } catch (err) {
      this.logger.error('Error signing the credential', err);
      throw new InternalServerErrorException('Problem signing the credential');
    }
    this.logger.debug(`signed credential (${format})`);

    const signedObj = signResult.signed as any;
    // For ldp_vc the proof lives on the signed object; for enveloped formats
    // there is no detached proof to persist separately.
    const proof = format === 'ldp_vc' ? (signedObj.proof as Proof) : undefined;

    // TODO: add created by and updated by
    const newCred = await this.prisma.verifiableCredentials.create({
      data: {
        id: credInReq.id,
        type: credInReq.type,
        issuer: issuerId,
        // VC 2.0 credentials carry validFrom/validUntil instead of
        // issuanceDate/expirationDate; store them in the same columns.
        issuanceDate: credInReq.issuanceDate ?? (credInReq as any).validFrom,
        expirationDate: credInReq.expirationDate ?? (credInReq as any).validUntil,
        subject: credInReq.credentialSubject as JwtCredentialSubject,
        subjectId: (credInReq.credentialSubject as JwtCredentialSubject).id,
        proof: proof,
        credential_schema: issueRequest.credentialSchemaId, //because they can't refer to the schema db from here through an ID
        signed: signedObj as object,
        format,
        enveloped: signResult.enveloped,
        statusListCredential,
        statusListIndex,
        tags: issueRequest.tags,
      },
    });

    if (!newCred) {
      this.logger.error('Problem saving credential to db');
      throw new InternalServerErrorException('Problem saving credential to db');
    }
    this.logger.debug('saved credential to db');

    // Enveloped formats return the raw compact string as the credential so a
    // wallet can store it directly; ldp_vc returns the JSON-LD object (as today).
    let res: any;
    if (format === 'ldp_vc') {
      res = newCred.signed;
      delete res['options'];
    } else {
      res = signResult.enveloped;
    }
    return {
      credential: res,
      credentialSchemaId: newCred.credential_schema,
      createdAt: newCred.updated_at.toISOString(),
      updatedAt: newCred.updated_at.toISOString(),
      createdBy: '',
      updatedBy: '',
      tags: newCred.tags,
      format,
    };
  }

  async deleteCredential(id: string) {
    try {
      const credential = await this.prisma.verifiableCredentials.update({
        where: { id: id },
        data: {
          status: 'REVOKED',
        },
      });
      // Also flip the StatusList bit so verifiers relying on the published
      // bitstring (not the DB) see the revocation. Best-effort; the DB status
      // remains the source of truth for the by-id verify path.
      if (
        this.statusListEnabled &&
        (credential as any).statusListCredential != null &&
        (credential as any).statusListIndex != null
      ) {
        try {
          await this.statusListService.setRevoked(
            (credential as any).statusListCredential,
            (credential as any).statusListIndex,
            credential.issuer
          );
        } catch (err) {
          this.logger.error('Error updating status list on revoke', err);
        }
      }
      return credential;
    } catch (err) {
      this.logger.error('Error revoking/soft deleting the credential: ', err);
      throw new InternalServerErrorException('Error deleting the credential.');
    }
  }

  async getCredentialsBySubjectOrIssuer(
    getCreds: GetCredentialsBySubjectOrIssuer,
    page = 1,
    limit = 5
  ) {
    const filteringSubject = getCreds.subject;
    const credentials = await this.prisma.verifiableCredentials.findMany({
      where: {
        issuer: getCreds.issuer?.id,
        AND: filteringSubject
          ? Object.keys(filteringSubject).map((key: string) => ({
              subject: {
                path: [key.toString()],
                equals: filteringSubject[key],
              },
            }))
          : [],
      },
      select: {
        id: true,
        signed: true,
      },
      skip: (page - 1) * limit,
      take: limit,
      orderBy: {
        issuanceDate: 'desc',
      },
    });

    if (!credentials.length) {
      this.logger.error('Error fetching credentials');
      throw new InternalServerErrorException('Error fetching credentials');
    }

    return credentials.map((cred) => {
      const signed: W3CCredential = cred.signed as W3CCredential;
      // formatting the output as per the spec
      delete signed['id'];
      delete signed['options'];
      return { id: cred.id, ...signed };
    });
  }

  // Serves the signed StatusList/RevocationList2020 credential so verifiers can
  // check revocation without contacting the issuer's DB (P0.6).
  async getStatusListCredential(id: string) {
    const signed = await this.statusListService.getStatusListCredential(id);
    if (!signed) throw new NotFoundException('Status list credential not found');
    return signed;
  }

  async getRevocationList(
    issuerId: string,
    page = 1,
    limit= 1000,
  ){
    let revocationList: RevocationListDTO[]

    if (issuerId === "") {
      throw new InternalServerErrorException('Please provide a valid issuer ID');
    }
    
    try {
      revocationList = await this.prisma.verifiableCredentials.findMany({
        where: {
          issuer: issuerId,
          status: VCStatus.REVOKED,
        },
        select: {
          id: true,
          tags : true,
          issuer : true,
          issuanceDate: true
        },
        skip: (page -1) * limit,
        take: limit,
        orderBy: {
          issuanceDate: 'desc',
        },
      }); 
    } catch (error) {
      this.logger.error('Error fetching RevocationList');
      throw new InternalServerErrorException('Error fetching revocationList');
    }
    return revocationList 
  }
}
