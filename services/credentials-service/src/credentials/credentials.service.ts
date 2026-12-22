import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  OnModuleInit,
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
import { StatusListService, StatusPurpose } from './utils/status-list.service';
import { StatusDetail, StatusResult } from './dto/verify-response.dto';
import { isForeignListAddress, listIdFromTokenUri } from './utils/status-list-uri';
import { repairSignedList } from './utils/status-list-repair';
import { createHash } from 'crypto';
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
import { LEGACY_DELETE_REASON, NOTE_MAX_LENGTH, STATUS_ACTIONS, StatusAction } from './status-reasons';

const VC_V1 = 'https://www.w3.org/2018/credentials/v1';
const VC_V2 = 'https://www.w3.org/ns/credentials/v2';
const NOTHING_PROMISED = ['NO_STATUS_ENTRY', 'UNSUPPORTED_FORMAT'];
// A revoke that loses a race with another status change reads again and tries again this many times.
const REVOKE_ATTEMPTS = 3;
export const STATUS_HISTORY_ORDER = [{ createdAt: 'asc' as const }, { seq: 'asc' as const }];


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
export class CredentialsService implements OnModuleInit {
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
  private allowUncheckedStatus = process.env.ALLOW_UNCHECKED_STATUS === 'true';
  private suspensionEnabled = process.env.STATUS_SUSPENSION_ENABLED !== 'false';
  private convertJsonLdToVc2 = process.env.STATUS_LIST_CREDENTIAL_VERSION === '2.0';
  private clockSkewMs = () =>
    (process.env.VERIFY_CLOCK_SKEW_SECONDS !== undefined ? Number(process.env.VERIFY_CLOCK_SKEW_SECONDS) : 300) * 1000;
  private trustedStatusIssuers = () =>
    (process.env.STATUS_TRUSTED_ISSUERS || '').split(',').map((v) => v.trim()).filter(Boolean);
  private verifiedLists = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly identityUtilsService: IdentityUtilsService,
    private readonly renderingUtilsService: RenderingUtilsService,
    private readonly schemaUtilsService: SchemaUtilsSerivce,
    private readonly credentialFormatService: CredentialFormatService,
    private readonly statusListService: StatusListService
  ) {}

  onModuleInit() {
    void this.init().catch(() => undefined);
  }

  private librariesLoading: Promise<void> | null = null;

  init(): Promise<void> {
    if (!this.librariesLoading) {
      this.librariesLoading = this.loadLibraries().catch((err) => {
        this.librariesLoading = null;
        throw err;
      });
    }
    return this.librariesLoading;
  }

  private async loadLibraries() {
    const vc = await import('@digitalbazaar/vc');
    const { Ed25519VerificationKey2020 } = await import('@digitalbazaar/ed25519-verification-key-2020');
    const { Ed25519Signature2020 } = await import('@digitalbazaar/ed25519-signature-2020');
    const { Ed25519VerificationKey2018 } = await import('@digitalbazaar/ed25519-verification-key-2018');
    const { Ed25519Signature2018 } = await import('@digitalbazaar/ed25519-signature-2018');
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
        // Only an unknown DID is an unresolvable issuer; an identity-service outage stays unclassified.
        throw e instanceof NotFoundException ? new VerifyError(e.message, 'ISSUER_KEY_UNRESOLVED') : e;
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
      if (credToVerify?.proof?.type === "RsaSignature2018") {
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

      const st = await this.evaluateStatus(
        (credToVerify as any)?.credentialStatus,
        status,
        'NO_STATUS_ENTRY',
        issuerId
      );

      const proofOk = !!results?.verified && replay.ok;
      const validity = this.checkValidity(undefined, credToVerify);
      return {
        ...this.buildVerifyResult(status, st, proofOk, validity.expired, validity.validFrom, {
          ...(replay.checked && { replay: replay.ok ? 'OK' : 'NOK' }),
        }),
        validity: { notBefore: validity.notBefore, notAfter: validity.notAfter },
        ...(!results?.verified
          ? {
              errors: [
                {
                  message: 'Proof verification failed',
                  // The library also fails the proof of an expired credential, so with the
                  // dates out of window the cause is not known; checks.expired/validFrom say which.
                  ...(validity.expired === 'OK' && validity.validFrom === 'OK' && { code: 'SIGNATURE_INVALID' }),
                },
              ],
            }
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

  // Folds the OUTER JWT claims (`exp`/`nbf`/`iat`, epoch seconds) and the
  // W3C VC dates (`expirationDate`/`validUntil`, `issuanceDate`/`validFrom`)
  // into one verdict. For jwt_vc_json the VC lives under payload.vc, so the
  // outer claims must be passed separately or they are never read. Either
  // source being out of window fails the check. A value that does not parse is
  // ignored: it neither fails the check nor sets a bound. The clock skew
  // (VERIFY_CLOCK_SKEW_SECONDS) only forgives a start date a little in the
  // future; an end date in the past is expired. `notBefore`/`notAfter` are the
  // window the verdict was judged against (latest start, earliest end), ISO-8601,
  // or null when the credential carries no such date.
  private checkValidity(
    outer: any,
    vc: any,
  ): { expired: 'OK' | 'NOK'; validFrom: 'OK' | 'NOK'; notBefore: string | null; notAfter: string | null } {
    const ms = (v: any, epochSeconds = false): number | undefined =>
      v === undefined || v === null ? undefined : epochSeconds ? Number(v) * 1000 : Date.parse(v);
    const defined = (xs: Array<number | undefined>) =>
      xs.filter((x): x is number => x !== undefined && !Number.isNaN(x));
    const ends = defined([ms(outer?.exp, true), ms(vc?.expirationDate), ms(vc?.validUntil)]);
    const starts = defined([ms(outer?.nbf, true), ms(outer?.iat, true), ms(vc?.validFrom), ms(vc?.issuanceDate)]);
    const now = Date.now();
    const skew = this.clockSkewMs();
    const iso = (t?: number): string | null => {
      const d = new Date(t ?? Number.NaN);
      return Number.isNaN(d.getTime()) ? null : d.toISOString();
    };
    return {
      expired: ends.some((t) => t < now) ? 'NOK' : 'OK',
      validFrom: starts.some((t) => t > now + skew) ? 'NOK' : 'OK',
      notBefore: iso(starts.length ? Math.max(...starts) : undefined),
      notAfter: iso(ends.length ? Math.min(...ends) : undefined),
    };
  }

  // Maps identity-service's free-text verify failure to a stable code. Transport
  // failures from identity.utils ("Error verifying …") are not a verdict on the
  // credential, so they stay unclassified. A verdict with no reason is still a
  // verdict: SIGNATURE_INVALID.
  private classifyIdentityError(message = ''): VerifyErrorCode | undefined {
    if (/^Error verifying (JWT|SD-JWT|mdoc)$/.test(message)) return undefined;
    // identity-service's own database failing is an outage, not a verdict.
    if (/^Error fetching DID: .+ from db/.test(message)) return undefined;
    if (
      /No kid header or DID given|No verification method matching kid|No JWK verification method|^DID: .+ not found|^Error fetching DID: .+ from web/.test(
        message,
      )
    ) {
      return 'ISSUER_KEY_UNRESOLVED';
    }
    if (/Invalid Compact JWS|Invalid Token or Protected Header|Invalid JWT|Unexpected token|Unexpected end of JSON|No documents in mdoc/i.test(message)) {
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
      let tokenClaims: any;
      let mdocDocType: string | undefined;
      let mdocIssuer: string | undefined;
      if (isSdJwt) {
        const res = await this.identityUtilsService.verifySdJwt(compact, undefined, {
          nonce: options?.challenge,
          audience: options?.domain,
        });
        verified = res.verified;
        claims = res.claims;
        identityError = res.error;
        tokenClaims = res.claims;
      } else if (isMdoc) {
        const res = await this.identityUtilsService.verifyMdoc(compact);
        verified = res.verified;
        claims = res.claims;
        identityError = res.error;
        mdocDocType = res.docType;
        mdocIssuer = res.issuer;
      } else {
        const res = await this.identityUtilsService.verifyJwt(compact);
        verified = res.verified;
        claims = res.payload?.vc || res.payload;
        identityError = res.error;
        tokenClaims = res.payload;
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
        ? { expired: 'OK' as const, validFrom: 'OK' as const, notBefore: null, notAfter: null }
        : isSdJwt
          ? this.checkValidity(claims, claims?.vc ?? claims)
          : this.checkValidity(tokenClaims, claims);

      const identityCode = verified ? undefined : this.classifyIdentityError(identityError);
      const tokenRef = isSdJwt ? claims?.status?.status_list : undefined;
      const w3cStatus = claims?.credentialStatus || claims?.vc?.credentialStatus;
      const credentialStatus = isMdoc
        ? undefined
        : tokenRef
          ? [
            { type: 'TokenStatusListEntry', idx: tokenRef.idx, uri: tokenRef.uri },
            ...[].concat(w3cStatus ?? []).filter((e: any) => e?.statusPurpose === 'suspension'),
          ]
          : w3cStatus;
      const issuer = isMdoc ? undefined : tokenClaims?.iss ?? claims?.issuer?.id ?? claims?.issuer;
      const st = await this.evaluateStatus(
        credentialStatus,
        status,
        isMdoc ? 'UNSUPPORTED_FORMAT' : 'NO_STATUS_ENTRY',
        issuer
      );

      return {
        ...this.buildVerifyResult(status, st, !!verified, validity.expired, validity.validFrom, {
          // Key-binding replay result, only when the caller asked for it
          // (SD-JWT + challenge/domain) and it was actually evaluated: 'OK'
          // on success, 'NOK' when the KB-JWT check failed. Omitted = not
          // checked (no challenge, or the issuer signature failed first).
          ...(isSdJwt && !!(options?.challenge || options?.domain) && (verified || kbFailed) && {
            replay: verified ? 'OK' : 'NOK',
          }),
        }),
        validity: { notBefore: validity.notBefore, notAfter: validity.notAfter },
        ...(mdocDocType ? { docType: mdocDocType } : {}),
        ...(verified && (isMdoc ? mdocIssuer : issuer) ? { issuer: isMdoc ? mdocIssuer : issuer } : {}),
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
    await this.init();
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

  private async evaluateStatus(
    credentialStatus: any,
    dbStatus?: VCStatus,
    noMechanismReason = 'NO_STATUS_ENTRY',
    credentialIssuer?: string
  ) {
    // With the status lists off they are not read: a stored credential is decided by its stored state
    const storedStateDecides =
      !this.statusListEnabled &&
      (dbStatus === VCStatus.ISSUED || dbStatus === VCStatus.SUSPENDED || dbStatus === VCStatus.REVOKED);
    const entries = storedStateDecides ? [] : [].concat(credentialStatus ?? []);
    let details: StatusDetail[];
    if (entries.length) {
      details = await Promise.all(entries.map((e) => this.checkStatusEntry(e, credentialIssuer)));
      if (dbStatus === VCStatus.REVOKED) details.push({ purpose: 'revocation', result: 'FAILED', reason: 'REVOKED' });
      if (dbStatus === VCStatus.SUSPENDED || dbStatus === VCStatus.ISSUED) {
        const hadSuspension = details.some((d) => d.purpose === 'suspension');
        if (hadSuspension || dbStatus === VCStatus.SUSPENDED) {
          details = details.filter((d) => d.purpose !== 'suspension');
          details.push(
            dbStatus === VCStatus.SUSPENDED
              ? { purpose: 'suspension', result: 'FAILED', reason: 'SUSPENDED' }
              : { purpose: 'suspension', result: 'OK', reason: 'DB_STATE' }
          );
        }
      }
    } else if (dbStatus === VCStatus.REVOKED) {
      details = [{ purpose: 'revocation', result: 'FAILED', reason: 'REVOKED' }];
    } else if (dbStatus === VCStatus.SUSPENDED) {
      details = [{ purpose: 'suspension', result: 'FAILED', reason: 'SUSPENDED' }];
    } else if (dbStatus === VCStatus.ISSUED) {
      details = [{ purpose: 'revocation', result: 'OK', reason: 'DB_STATE' }];
    } else {
      details = [{ purpose: 'revocation', result: 'NOT_CHECKED', reason: noMechanismReason }];
    }

    const unchecked = details.filter((d) => d.result === 'NOT_CHECKED');
    const status: StatusResult = details.some((d) => d.result === 'FAILED')
      ? 'FAILED'
      : unchecked.length
        ? 'NOT_CHECKED'
        : 'OK';
    const accepted =
      status === 'OK' ||
      (status === 'NOT_CHECKED' &&
        (this.allowUncheckedStatus ||
          unchecked.every((d) => NOTHING_PROMISED.includes(d.reason))));
    const warnings = unchecked.map((d) => `status not checked: ${d.reason}`);
    return { status, accepted, details, warnings };
  }

  private async checkStatusEntry(entry: any, credentialIssuer?: string): Promise<StatusDetail> {
    const purpose = entry?.statusPurpose ?? 'revocation';
    const notChecked = (reason: string): StatusDetail => ({ purpose, result: 'NOT_CHECKED', reason });
    if (!this.statusListEnabled) return notChecked('STATUS_DISABLED');

    let ref: any;
    let index: number;
    let listId: string | null;
    if (entry?.type === 'TokenStatusListEntry') {
      ref = entry.uri;
      index = Number(entry.idx);
      if (typeof ref !== 'string' || !ref || !Number.isInteger(index)) return notChecked('MALFORMED_VALUE_ERROR');
      listId = listIdFromTokenUri(ref);
    } else {
      const legacy = entry?.type === 'RevocationList2020Status';
      if (entry?.type && entry.type !== 'BitstringStatusListEntry' && !legacy) {
        return notChecked('UNSUPPORTED_TYPE');
      }
      ref = legacy || !entry?.statusListCredential ? entry?.revocationListCredential : entry.statusListCredential;
      index = Number.parseInt(legacy || entry?.statusListIndex == null ? entry?.revocationListIndex : entry.statusListIndex, 10);
      if (typeof ref !== 'string' || !ref || Number.isNaN(index)) return notChecked('MALFORMED_VALUE_ERROR');
      listId = this.statusListService.localListId(ref);
    }
    if (!listId) return notChecked('REMOTE_LIST_NOT_SUPPORTED');
    const checked = await this.statusListService.checkBit(listId, index, purpose, (signed) =>
      this.verifyStatusListCredential(signed, credentialIssuer)
    );
    // an address outside this service whose list is not here is a list hosted elsewhere
    if (checked.reason === 'STATUS_RETRIEVAL_ERROR' && isForeignListAddress(ref, entry?.type === 'TokenStatusListEntry' ? 'token' : 'list')) {
      return notChecked('REMOTE_LIST_NOT_SUPPORTED');
    }
    return { purpose, ...checked };
  }

  async verifyStatusListCredential(signed: any, credentialIssuer?: string): Promise<string | null> {
    const FAIL = 'STATUS_VERIFICATION_ERROR';
    if (!signed) return FAIL;

    const listIssuer = signed.issuer?.id ?? signed.issuer;
    const trusted = [credentialIssuer, ...this.trustedStatusIssuers()].filter(Boolean);
    if (!listIssuer || !trusted.includes(listIssuer)) return FAIL;

    const now = Date.now();
    const skew = this.clockSkewMs();
    const from = Date.parse(signed.validFrom ?? signed.issuanceDate);
    if (!Number.isNaN(from) && from > now + skew) return FAIL;
    const until = Date.parse(signed.validUntil ?? signed.expirationDate);
    if (!Number.isNaN(until) && until < now - skew) return FAIL;

    const key = createHash('sha256').update(JSON.stringify(signed)).digest('hex');
    const seen = this.verifiedLists.get(key);
    if (seen && now - seen < 60000) return null;

    const res: any = await this.verifyCredential(repairSignedList(signed));
    if (res?.checks?.[0]?.proof !== 'OK') return FAIL;
    if (this.verifiedLists.size > 200) this.verifiedLists.clear();
    this.verifiedLists.set(key, now);
    return null;
  }

  private buildVerifyResult(
    dbStatus: VCStatus | undefined,
    st: Awaited<ReturnType<CredentialsService['evaluateStatus']>>,
    proofOk: boolean,
    expired: 'OK' | 'NOK',
    validFrom: 'OK' | 'NOK',
    extraChecks: Record<string, string> = {}
  ) {
    const outcome = (purpose: string) => {
      const d = st.details.filter((x) => x.purpose === purpose);
      return d.some((x) => x.result === 'FAILED') ? 'NOK' : d.length && d.every((x) => x.result === 'OK') ? 'OK' : undefined;
    };
    const revoked = outcome('revocation');
    const suspended = outcome('suspension');
    return {
      verified: proofOk && expired === 'OK' && validFrom === 'OK' && st.accepted,
      status: dbStatus,
      checks: [
        {
          ...(revoked && { revoked }),
          ...(suspended && { suspended }),
          statusPolicy: st.accepted ? 'OK' : 'NOK',
          expired,
          validFrom,
          proof: proofOk ? 'OK' : 'NOK',
          ...extraChecks,
        },
      ],
      statusCheck: { result: st.status, accepted: st.accepted, details: st.details },
      ...(st.warnings.length && { warnings: st.warnings }),
    };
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
    if (!(signatureType in supportedSignatures)) {
      throw new NotFoundException("Suite for signature type not found");
    }
    if (!supportedSignatures[signatureType].includes(verificationMethod?.type)) {
      throw new NotFoundException("Suite for verification type not found");
    }
    if(signatureType === "DataIntegrityProof") {
      // The verifier reads the public key from the verification method via the document loader.
      await this.init();
      const suites = {"ecdsa-rdfc-2019": this.map.ecdsaRdfc2019, "eddsa-rdfc-2022": this.map.eddsaRdfc2022};
      if(!suites[cryptosuite]) throw new NotFoundException(`Cryptosuite '${cryptosuite}' not supported`);
      return new this.map.DataIntegrityProof({cryptosuite: suites[cryptosuite]});
    }
    await this.init();
    if(!this.map[verificationMethod?.type]) throw new NotFoundException("Library not loaded");
    let keyPair = await this.map[verificationMethod?.type].from(verificationMethod);
    return new this.map[signatureType]({ key: keyPair });
  }

  getDocumentLoader(didDoc: DIDDocument) {
    return jsigs.extendContextLoader(async url => {
      if (url === didDoc?.id) {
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

  private isVc2(cred: any): boolean {
    return [].concat(cred['@context'] || []).includes(VC_V2);
  }

  private upgradeToVc2(cred: any) {
    const ctx: any[] = [].concat(cred['@context'] || []);
    if (!ctx.includes(VC_V2)) {
      cred['@context'] = ctx.includes(VC_V1) ? ctx.map((c) => (c === VC_V1 ? VC_V2 : c)) : [VC_V2, ...ctx];
    }
    if (cred.issuanceDate !== undefined) {
      cred.validFrom = cred.validFrom ?? cred.issuanceDate;
      delete cred.issuanceDate;
    }
    if (cred.expirationDate !== undefined) {
      cred.validUntil = cred.validUntil ?? cred.expirationDate;
      delete cred.expirationDate;
    }
  }

  async issueCredential(issueRequest: IssueCredentialDTO) {
    this.logger.debug(`Received issue credential request`);
    const credInReq = issueRequest.credential;
    const issuerRef = (credInReq.issuer as any)?.id ?? credInReq.issuer;
    if (typeof issuerRef !== 'string' || issuerRef === '') {
      throw new BadRequestException('credential.issuer must be the issuer DID, or an object with an id');
    }
    const format: CredentialFormat = issueRequest.format || 'ldp_vc';
    // Only ldp_vc carries a list of subjects. SD-JWT VC and mdoc would turn it into claims named "0", "1".
    if (format !== 'ldp_vc' && Array.isArray(credInReq.credentialSubject)) {
      throw new BadRequestException(`credentialSubject must be a single object for the ${format} format`);
    }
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

    const issuerId = (credInReq.issuer as any)?.id || (credInReq.issuer as string);

    // Optionally reserve a status-list index and embed credentialStatus
    // BEFORE signing so the proof covers it. Off by default → ldp_vc unchanged.
    let statusListCredential: string | undefined;
    let statusListIndex: number | undefined;
    let suspensionListCredential: string | undefined;
    let suspensionListIndex: number | undefined;
    // A position is reserved before signing, so give it back when the credential is not issued.
    // Failing to give it back only wastes the position, so it is logged and never replaces the real error.
    const releaseSlots = async () => {
      const slots: Array<[string | undefined, number | undefined, StatusPurpose]> = [
        [statusListCredential, statusListIndex, 'revocation'],
        [suspensionListCredential, suspensionListIndex, 'suspension'],
      ];
      for (const [list, index, purpose] of slots) {
        if (list === undefined || index === undefined) continue;
        try {
          await this.statusListService.releaseIndex(list, index, issuerId, purpose);
        } catch (err) {
          this.logger.warn(`Could not release status list position ${list}#${index}`, err);
        }
      }
    };
    if (this.statusListEnabled && format !== 'mso_mdoc') {
      // The standard status entry is only defined in the VC 2.0 context, and JSON-LD signing fails on
      // undefined terms. A VC 1.1 JSON-LD credential is converted only when the operator asked for it.
      if (format === 'ldp_vc' && !this.convertJsonLdToVc2 && !this.isVc2(credInReq)) {
        throw new BadRequestException(
          `With the status list on, JSON-LD credentials must be VC 2.0. Send the VC 2.0 context (${VC_V2}), ` +
            'or ask the operator to set STATUS_LIST_CREDENTIAL_VERSION=2.0 to convert VC 1.1 credentials.'
        );
      }
      try {
        const allocation = await this.statusListService.allocateIndex(issuerId);
        statusListCredential = allocation.statusListCredential;
        statusListIndex = allocation.index;
        const entry = this.statusListService.buildCredentialStatus(statusListCredential, statusListIndex);
        if (this.suspensionEnabled) {
          const suspension = await this.statusListService.allocateIndex(issuerId, 'suspension');
          suspensionListCredential = suspension.statusListCredential;
          suspensionListIndex = suspension.index;
          (credInReq as any).credentialStatus = [
            entry,
            this.statusListService.buildCredentialStatus(suspensionListCredential, suspensionListIndex, 'suspension'),
          ];
        } else {
          (credInReq as any).credentialStatus = entry;
        }
        if (format === 'ldp_vc') this.upgradeToVc2(credInReq);
      } catch (err) {
        this.logger.error('Error allocating status list index', err);
        await releaseSlots();
        // e.g. an issuer DID identity-service does not know is the caller's mistake, not ours
        if (err instanceof HttpException && err.getStatus() < 500) throw err;
        throw new InternalServerErrorException('Problem allocating status list index');
      }
    }

    // sign the credential in the requested format
    let signResult: SignResult;
    try {
      signResult = await this.credentialFormatService.signInFormat(
        credInReq,
        issuerId,
        format,
        {
          disclosable: issueRequest.disclosable,
          holderJwk: issueRequest.holderJwk,
          holderKid: issueRequest.holderKid,
          docType: issueRequest.docType,
          namespaces: issueRequest.namespaces,
          vct: issueRequest.vct,
          statusList:
            statusListCredential !== undefined && statusListIndex !== undefined
              ? { listId: statusListCredential, index: statusListIndex }
              : undefined,
        }
      );
    } catch (err) {
      this.logger.error('Error signing the credential', err);
      await releaseSlots();
      if (err instanceof HttpException && err.getStatus() < 500) throw err;
      throw new InternalServerErrorException('Problem signing the credential');
    }
    this.logger.debug(`signed credential (${format})`);

    const signedObj = signResult.signed as any;
    // For ldp_vc the proof lives on the signed object; for enveloped formats
    // there is no detached proof to persist separately.
    const proof = format === 'ldp_vc' ? (signedObj.proof as Proof) : undefined;

    // TODO: add created by and updated by
    let newCred: VerifiableCredentials;
    try {
      newCred = await this.prisma.verifiableCredentials.create({
        data: {
          id: credInReq.id,
          type: credInReq.type,
          issuer: issuerId,
          // VC 2.0 credentials carry validFrom/validUntil instead of
          // issuanceDate/expirationDate; store them in the same columns.
          issuanceDate: credInReq.issuanceDate ?? (credInReq as any).validFrom,
          expirationDate: credInReq.expirationDate ?? (credInReq as any).validUntil,
          subject: credInReq.credentialSubject as JwtCredentialSubject,
          // a subject without an id, or several subjects, has no single subject id
          subjectId: Array.isArray(credInReq.credentialSubject)
            ? null
            : (credInReq.credentialSubject as JwtCredentialSubject).id ?? null,
          proof: proof,
          credential_schema: issueRequest.credentialSchemaId, //because they can't refer to the schema db from here through an ID
          signed: signedObj as object,
          format,
          enveloped: signResult.enveloped,
          statusListCredential,
          statusListIndex,
          suspensionListCredential,
          suspensionListIndex,
          tags: issueRequest.tags,
        },
      });
    } catch (err) {
      // releaseIndex leaves a position alone when a credential row already holds it
      await releaseSlots();
      throw err;
    }

    if (!newCred) {
      await releaseSlots();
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
    return (await this.revokeWithPrevious(id, LEGACY_DELETE_REASON, null)).credential;
  }

  private async revokeWithPrevious(id: string, reasonCode: string, note: string | null) {
    try {
      const { credential, previousStatus } = await this.revokeInTransaction(id, reasonCode, note);
      if (
        this.statusListEnabled &&
        credential.statusListCredential != null &&
        credential.statusListIndex != null
      ) {
        try {
          await this.statusListService.applyPendingRevocations(credential.statusListCredential);
        } catch (err) {
          this.logger.error('Error updating status list on revoke; worker will retry', err);
        }
      }
      return { credential, previousStatus };
    } catch (err) {
      this.logger.error('Error revoking/soft deleting the credential: ', err);
      if (err instanceof HttpException && err.getStatus() < 500) throw err;
      throw new InternalServerErrorException('Error deleting the credential.');
    }
  }

  // The status is read and changed inside one transaction, and the change only applies while the
  // status is still the one that was read. A suspend or revoke that gets in between makes the update
  // match nothing: read again and retry, so the history row always names the status really replaced.
  private async revokeInTransaction(id: string, reasonCode: string, note: string | null) {
    for (let attempt = 0; attempt < REVOKE_ATTEMPTS; attempt++) {
      const done = await this.prisma.$transaction(async (tx) => {
        const before = await tx.verifiableCredentials.findUnique({ where: { id } });
        if (!before) throw new NotFoundException('Credential not found');
        // already revoked: nothing to write and no history row
        if (before.status === VCStatus.REVOKED) return { credential: before, previousStatus: before.status };

        const changed = await tx.verifiableCredentials.updateMany({
          where: { id, status: before.status },
          data: { status: VCStatus.REVOKED, statusListSynced: false, updated_at: new Date() },
        });
        if (changed.count !== 1) return undefined;
        await tx.credentialStatusEvents.create({
          data: {
            credentialId: id,
            action: 'REVOKE',
            fromStatus: before.status,
            toStatus: VCStatus.REVOKED,
            reasonCode,
            note,
          },
        });
        const credential = await tx.verifiableCredentials.findUnique({ where: { id } });
        return { credential: credential ?? { ...before, status: VCStatus.REVOKED }, previousStatus: before.status };
      });
      if (done) return done;
    }
    throw new ConflictException('The credential kept changing while it was being revoked; try again.');
  }

  async getStatusReasons(action?: string) {
    const wanted = action === undefined || action === '' ? undefined : action.toUpperCase();
    if (wanted !== undefined && !(STATUS_ACTIONS as readonly string[]).includes(wanted)) {
      throw new BadRequestException(`action must be one of: ${STATUS_ACTIONS.map((a) => a.toLowerCase()).join(', ')}`);
    }
    const rows = await this.prisma.statusReasons.findMany({
      where: { active: true, ...(wanted ? { action: wanted } : {}) },
      orderBy: [{ action: 'asc' }, { sortOrder: 'asc' }, { code: 'asc' }],
    });
    const out: Record<string, { code: string; label: string; description: string | null }[]> = {};
    for (const a of wanted ? [wanted] : STATUS_ACTIONS) out[a] = [];
    for (const r of rows) out[r.action]?.push({ code: r.code, label: r.label, description: r.description });
    return out;
  }

  private async requireReason(action: StatusAction, body: { reasonCode?: unknown; note?: unknown } | undefined) {
    const allowed = (await this.getStatusReasons(action))[action].map((r) => r.code);
    const reasonCode = typeof body?.reasonCode === 'string' ? body.reasonCode.trim() : '';
    if (!allowed.includes(reasonCode)) {
      throw new BadRequestException(`reasonCode is required for ${action.toLowerCase()}; one of: ${allowed.join(', ')}`);
    }
    let note: string | null = null;
    if (body?.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string' || body.note.length > NOTE_MAX_LENGTH) {
        throw new BadRequestException(`note must be text of up to ${NOTE_MAX_LENGTH} characters`);
      }
      note = body.note.trim() || null;
    }
    return { reasonCode, note };
  }

  async revokeCredential(id: string, body: { reasonCode?: unknown; note?: unknown }) {
    const { reasonCode, note } = await this.requireReason('REVOKE', body);
    const { credential, previousStatus } = await this.revokeWithPrevious(id, reasonCode, note);
    return { id, status: credential.status, previousStatus, action: 'REVOKE', reasonCode, note };
  }

  async suspendCredential(id: string, body: { reasonCode?: unknown; note?: unknown }) {
    return this.changeSuspension(id, 'SUSPEND', body);
  }

  async reinstateCredential(id: string, body: { reasonCode?: unknown; note?: unknown }) {
    return this.changeSuspension(id, 'REINSTATE', body);
  }

  private async changeSuspension(id: string, action: 'SUSPEND' | 'REINSTATE', body: { reasonCode?: unknown; note?: unknown }) {
    const { reasonCode, note } = await this.requireReason(action, body);
    const from = action === 'SUSPEND' ? VCStatus.ISSUED : VCStatus.SUSPENDED;
    const to = action === 'SUSPEND' ? VCStatus.SUSPENDED : VCStatus.ISSUED;

    const cred = await this.prisma.verifiableCredentials.findUnique({
      where: { id },
      select: { status: true, suspensionListCredential: true, suspensionListIndex: true },
    });
    if (!cred) throw new NotFoundException('Credential not found');
    if (cred.status === VCStatus.REVOKED) {
      throw new ConflictException('This credential is revoked. Revocation is permanent: it cannot be suspended or reinstated.');
    }
    if (cred.status !== from) {
      throw new ConflictException(`Cannot ${action.toLowerCase()} a credential that is ${cred.status}; it must be ${from}.`);
    }
    if (action === 'SUSPEND' && (cred.suspensionListCredential == null || cred.suspensionListIndex == null)) {
      throw new ConflictException(
        'This credential was issued without a suspension entry, so it cannot be suspended. Revoke it and issue a new one.'
      );
    }

    try {
      await this.prisma.$transaction(async (tx) => {
        const changed = await tx.verifiableCredentials.updateMany({
          where: { id, status: from },
          data: { status: to, suspensionListSynced: false, updated_at: new Date() },
        });
        if (changed.count !== 1) {
          throw new ConflictException('The credential changed while this request was running; check its status and try again.');
        }
        await tx.credentialStatusEvents.create({
          data: { credentialId: id, action, fromStatus: from, toStatus: to, reasonCode, note },
        });
      });
    } catch (err) {
      if (err instanceof HttpException) throw err;
      this.logger.error(`Error during ${action.toLowerCase()}`, err);
      throw new InternalServerErrorException(`Error during ${action.toLowerCase()}`);
    }

    if (this.statusListEnabled && cred.suspensionListCredential != null) {
      try {
        await this.statusListService.applyPendingSuspensions(cred.suspensionListCredential);
      } catch (err) {
        this.logger.error('Error updating suspension list; worker will retry', err);
      }
    }
    return { id, status: to, previousStatus: from, action, reasonCode, note };
  }

  async getStatusHistory(id: string) {
    const exists = await this.prisma.verifiableCredentials.findUnique({ where: { id }, select: { id: true } });
    if (!exists) throw new NotFoundException('Credential not found');
    const events = await this.prisma.credentialStatusEvents.findMany({
      where: { credentialId: id },
      orderBy: STATUS_HISTORY_ORDER,
    });
    return events.map(({ seq, ...event }) => event);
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

  async getStatusListCredentialWithMeta(id: string) {
    const result = await this.statusListService.getStatusListCredentialWithMeta(id);
    if (!result) throw new NotFoundException('Status list credential not found');
    return result;
  }

  async getStatusListToken(id: string) {
    const result = await this.statusListService.getStatusListToken(id);
    if (!result) throw new NotFoundException('Status list credential not found');
    return result;
  }

  async getRevocationList(
    issuerId: string,
    page = 1,
    limit = 1000,
  ) {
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
          tags: true,
          issuer: true,
          issuanceDate: true
        },
        skip: (page - 1) * limit,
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
