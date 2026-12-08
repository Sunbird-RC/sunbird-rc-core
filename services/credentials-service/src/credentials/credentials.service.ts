import {
  BadRequestException,
  ConflictException,
  HttpException,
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
import { StatusDetail, StatusResult } from './dto/verify-response.dto';
import { listIdFromTokenUri } from './utils/status-list-uri';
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

// Reasons that mean the issuer never promised a checkable status.
const VC_V1 = 'https://www.w3.org/2018/credentials/v1';
const VC_V2 = 'https://www.w3.org/ns/credentials/v2';
const NOTHING_PROMISED = ['NO_STATUS_ENTRY', 'UNSUPPORTED_FORMAT'];
// Oldest first; seq (insertion order) breaks ties between changes in the same millisecond.
export const STATUS_HISTORY_ORDER = [{ createdAt: 'asc' as const }, { seq: 'asc' as const }];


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
  // Verification policy: by default a credential that declares a status
  // mechanism we could not check is rejected. Set to 'true' to accept it
  // (still reported as NOT_CHECKED, never as OK).
  private allowUncheckedStatus = process.env.ALLOW_UNCHECKED_STATUS === 'true';
  // Every new credential also gets a suspension entry (a position in a second,
  // reversible list) so it can be suspended later. 'false' turns that off.
  private suspensionEnabled = process.env.STATUS_SUSPENSION_ENABLED !== 'false';
  // Allowed difference between this server's clock and a credential's / status
  // list's dates (VERIFY_CLOCK_SKEW_SECONDS, default 300).
  private clockSkewMs = () =>
    (process.env.VERIFY_CLOCK_SKEW_SECONDS !== undefined ? Number(process.env.VERIFY_CLOCK_SKEW_SECONDS) : 300) * 1000;
  // Issuers, besides a credential's own issuer, trusted to publish its status list.
  private trustedStatusIssuers = () =>
    (process.env.STATUS_TRUSTED_ISSUERS || '').split(',').map((v) => v.trim()).filter(Boolean);
  // A verified list stays trusted for a minute (keyed by its exact content).
  private verifiedLists = new Map<string, number>();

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
      const issuerId = (credToVerify.issuer?.id || credToVerify.issuer) as string;
      const did: DIDDocument = await this.identityUtilsService.resolveDID(
        issuerId
      );
      const credVerificationMethod = (credToVerify?.proof || {})[Object.keys(credToVerify?.proof || {})
        .find(d => d.indexOf("verificationMethod") > -1)]

      // VERIFYING THE JWS
      const vm = did.verificationMethod?.find(d => (d.id === credVerificationMethod || d.id === credVerificationMethod?.id));
      const suite = await this.getSuite(vm, credToVerify?.proof?.type, credToVerify?.proof?.cryptosuite);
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
          // The library refuses any credential with a credentialStatus unless it
          // is given a checkStatus function. Status is evaluated separately
          // below (evaluateStatus) and reported in `checks`, so this only lets
          // the signature check run.
          checkStatus: async () => ({ verified: true }),
        });
      }
      if (!results?.verified) {
        this.logger.error('Error in verifying credentials: ', results);
      }

      // Replay protection (P0.5): only enforced when the caller supplies
      // challenge/domain — existing callers that omit them are unaffected.
      const replay = this.checkChallengeDomain(credToVerify?.proof, options);

      // Status check (tri-state): OK / FAILED / NOT_CHECKED, see evaluateStatus.
      const st = await this.evaluateStatus(
        (credToVerify as any)?.credentialStatus,
        status,
        'NO_STATUS_ENTRY',
        issuerId
      );

      const proofOk = !!results?.verified && replay.ok;
      const expired =
        new Date(credToVerify.expirationDate ?? (credToVerify as any).validUntil).getTime() < Date.now()
          ? 'NOK'
          : 'OK'; // NOK represents expired
      const validFrom = this.validFromCheck(
        (credToVerify as any).validFrom ?? credToVerify.issuanceDate
      );
      return this.buildVerifyResult(status, st, proofOk, expired, validFrom, {
        ...(replay.checked && { replay: replay.ok ? 'OK' : 'NOK' }),
      });
    } catch (e) {
      this.logger.error('Error in verifying credentials: ', e);
      return {
        errors: [e],
      };
    }
  }

  // Verifies enveloped (jwt_vc_json / vc+sd-jwt) credentials by delegating the
  // signature check to identity-service, then applying the same expiry, status,
  // and replay checks as the JSON-LD path.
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
      let tokenClaims: any; // the JWT's own claims (exp, nbf, iss), not the credential inside it
      let mdocDocType: string | undefined;
      if (isSdJwt) {
        const res = await this.identityUtilsService.verifySdJwt(compact, undefined, {
          nonce: options?.challenge,
          audience: options?.domain,
        });
        verified = res.verified;
        claims = res.claims;
        tokenClaims = res.claims;
      } else if (isMdoc) {
        const res = await this.identityUtilsService.verifyMdoc(compact);
        verified = res.verified;
        claims = res.claims;
        mdocDocType = res.docType;
      } else {
        const res = await this.identityUtilsService.verifyJwt(compact);
        verified = res.verified;
        claims = res.payload?.vc || res.payload;
        tokenClaims = res.payload;
      }

      // mdoc has no exp/expirationDate concept at this level (validity is
      // its own validityInfo, already checked inside verifyMdoc's digest
      // pass) — treat as non-expiring here rather than misreading namespace
      // claims as JWT-shaped expiry fields.
      // Dates may be the JWT's own claims (exp / nbf) or the credential's
      // (validUntil / expirationDate, validFrom / issuanceDate).
      const dateEpoch = (v: any) => (v ? new Date(v).getTime() / 1000 : undefined);
      const expEpoch = isMdoc
        ? undefined
        : tokenClaims?.exp ?? dateEpoch(claims?.validUntil ?? claims?.expirationDate);
      const expired = expEpoch && expEpoch * 1000 < Date.now() ? 'NOK' : 'OK';
      const nbfEpoch = isMdoc
        ? undefined
        : tokenClaims?.nbf ?? dateEpoch(claims?.validFrom ?? claims?.issuanceDate);
      const validFrom = nbfEpoch === undefined ? 'OK' : this.validFromCheck(nbfEpoch * 1000);

      // Which status reference to use. SD-JWT VC carries the IETF Token Status
      // List claim (status.status_list); credentials issued before it existed
      // only have the W3C entry. mdoc has no status mechanism wired.
      // The IETF claim carries revocation only; a suspension entry exists only as
      // the W3C entry, so it is checked alongside.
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
      const result = this.buildVerifyResult(status, st, !!verified, expired, validFrom);
      return mdocDocType ? { ...result, docType: mdocDocType } : result;
    } catch (e) {
      this.logger.error('Error verifying enveloped credential: ', e);
      return { errors: [e] };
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
        this.logger.error('Error in verifying presentation: ', jwsResult.error);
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
      };
    } catch (e) {
      this.logger.error('Error in verifying presentation: ', e);
      return { errors: [e] };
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

  // Evaluates the status of a credential. Never returns OK unless a check
  // actually succeeded: anything that cannot be checked is NOT_CHECKED.
  //  - When the credential has a status entry, the list decides. The stored
  //    state (verify-by-id) can only make revocation stricter: REVOKED => FAILED.
  //    Suspension is different: the stored state decides both ways (ISSUED => OK,
  //    SUSPENDED => FAILED), because reinstating must not wait for the list.
  //  - With no status entry, the stored state IS the status (this service
  //    records revocations itself): ISSUED => OK, REVOKED => FAILED.
  //  - A credential that declares no status mechanism (or an mdoc) promised
  //    nothing, so it is accepted with a warning; a declared status that we
  //    could not check is rejected unless ALLOW_UNCHECKED_STATUS=true.
  private async evaluateStatus(
    credentialStatus: any,
    dbStatus?: VCStatus,
    noMechanismReason = 'NO_STATUS_ENTRY',
    credentialIssuer?: string
  ) {
    const entries = [].concat(credentialStatus ?? []);
    let details: StatusDetail[];
    if (entries.length) {
      details = await Promise.all(entries.map((e) => this.checkStatusEntry(e, credentialIssuer)));
      if (dbStatus === VCStatus.REVOKED) details.push({ purpose: 'revocation', result: 'FAILED', reason: 'REVOKED' });
      // verify-by-id: for suspension the stored state decides in both directions, so a
      // credential just reinstated (or just suspended) is right at once, before the list catches up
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

  // Supports the W3C BitstringStatusListEntry, the IETF Token Status List
  // reference of SD-JWT VC (status.status_list), and the legacy
  // RevocationList2020Status of credentials issued before Bitstring lists.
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
      index = parseInt(legacy || entry?.statusListIndex == null ? entry?.revocationListIndex : entry.statusListIndex, 10);
      if (typeof ref !== 'string' || !ref || isNaN(index)) return notChecked('MALFORMED_VALUE_ERROR');
      listId = this.statusListService.localListId(ref);
    }
    // Lists on another host are not fetched; only lists this service holds.
    if (!listId) return notChecked('REMOTE_LIST_NOT_SUPPORTED');
    return {
      purpose,
      ...(await this.statusListService.checkBit(listId, index, purpose, (signed) =>
        this.verifyStatusListCredential(signed, credentialIssuer)
      )),
    };
  }

  // Checks the status list credential itself before its bits are trusted:
  // its issuer, its validity dates and its signature. Returns the reason it
  // cannot be trusted, or null.
  async verifyStatusListCredential(signed: any, credentialIssuer?: string): Promise<string | null> {
    const FAIL = 'STATUS_VERIFICATION_ERROR';
    if (!signed) return FAIL;

    const listIssuer = signed.issuer?.id ?? signed.issuer;
    const trusted = [credentialIssuer, ...this.trustedStatusIssuers()].filter(Boolean);
    if (!listIssuer || !trusted.includes(listIssuer)) return FAIL;

    const now = Date.now();
    const skew = this.clockSkewMs();
    const from = Date.parse(signed.validFrom ?? signed.issuanceDate);
    if (!isNaN(from) && from > now + skew) return FAIL;
    const until = Date.parse(signed.validUntil ?? signed.expirationDate);
    if (!isNaN(until) && until < now - skew) return FAIL;

    const key = createHash('sha256').update(JSON.stringify(signed)).digest('hex');
    const seen = this.verifiedLists.get(key);
    if (seen && now - seen < 60000) return null;

    const res: any = await this.verifyCredential(repairSignedList(signed));
    if (res?.checks?.[0]?.proof !== 'OK') return FAIL;
    if (this.verifiedLists.size > 200) this.verifiedLists.clear();
    this.verifiedLists.set(key, now);
    return null;
  }

  // 'NOK' when a date is further in the future than the allowed clock skew.
  private validFromCheck(value: string | number | undefined): 'OK' | 'NOK' {
    if (value === undefined || value === null || value === '') return 'OK';
    const t = typeof value === 'number' ? value : Date.parse(value);
    if (isNaN(t)) return 'OK';
    return t > Date.now() + this.clockSkewMs() ? 'NOK' : 'OK';
  }

  // `revoked` is kept for existing callers (deprecated, use `status`): it only
  // reflects revocation, and is omitted when revocation was not checked.
  // `suspended` does the same for suspension, and appears only when a
  // suspension was checked or is recorded.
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
          status: st.status,
          statusAccepted: st.accepted,
          statusDetails: st.details,
          expired,
          validFrom,
          proof: proofOk ? 'OK' : 'NOK',
          ...extraChecks,
        },
      ],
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
      if(!this.map.DataIntegrityProof) await this.init();
      const suites = {"ecdsa-rdfc-2019": this.map.ecdsaRdfc2019, "eddsa-rdfc-2022": this.map.eddsaRdfc2022};
      if(!suites[cryptosuite]) throw new NotFoundException(`Cryptosuite '${cryptosuite}' not supported`);
      return new this.map.DataIntegrityProof({cryptosuite: suites[cryptosuite]});
    }
    if(!this.map[verificationMethod?.type]) await this.init();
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

  // VC Data Model 1.1 -> 2.0: the 2.0 context replaces the 1.1 one, and
  // issuanceDate / expirationDate become validFrom / validUntil.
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
    // mdoc carries no status reference, so it does not take a list position.
    let statusListCredential: string | undefined;
    let statusListIndex: number | undefined;
    let suspensionListCredential: string | undefined;
    let suspensionListIndex: number | undefined;
    if (this.statusListEnabled && format !== 'mso_mdoc') {
      try {
        const allocation = await this.statusListService.allocateIndex(issuerId);
        statusListCredential = allocation.statusListCredential;
        statusListIndex = allocation.index;
        const entry = this.statusListService.buildCredentialStatus(statusListCredential, statusListIndex);
        if (this.suspensionEnabled) {
          // a second position in the issuer's suspension list; entries are signed
          // with the credential, so a suspension entry cannot be added later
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
        // Bitstring Status List is defined for VC Data Model 2.0 only, so a
        // JSON-LD or JWT credential with a status entry is issued as 2.0.
        // (SD-JWT VC uses the IETF Token Status List claim instead.)
        if (format === 'ldp_vc' || format === 'jwt_vc_json') this.upgradeToVc2(credInReq);
      } catch (err) {
        // Do not issue a credential that can never be revoked.
        this.logger.error('Error allocating status list index', err);
        throw new InternalServerErrorException('Problem allocating status list index');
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
          statusList:
            statusListCredential !== undefined && statusListIndex !== undefined
              ? { listId: statusListCredential, index: statusListIndex }
              : undefined,
        }
      );
    } catch (err) {
      this.logger.error('Error signing the credential', err);
      // a request the signer refuses (for example a reserved SD-JWT claim name) is
      // the caller's error, not a server fault
      if (err instanceof HttpException && err.getStatus() < 500) throw err;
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
        suspensionListCredential,
        suspensionListIndex,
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

  // Revocation is permanent and works from any state, including SUSPENDED.
  // Revoking an already revoked credential succeeds and changes nothing (no
  // new history entry), through /revoke and DELETE alike.
  // The old DELETE route sends no reason, so its history entries say 'UNSPECIFIED'.
  async deleteCredential(id: string) {
    return (await this.revokeWithPrevious(id, LEGACY_DELETE_REASON, null)).credential;
  }

  private async revokeWithPrevious(id: string, reasonCode: string, note: string | null) {
    try {
      const before = await this.prisma.verifiableCredentials.findUnique({
        where: { id },
        select: { status: true },
      });
      if (!before) throw new NotFoundException('Credential not found');
      // The DB update is the revocation. statusListSynced=false marks that the
      // published list still has to catch up; the sync worker retries it if
      // the immediate attempt below fails.
      const [credential] = await this.prisma.$transaction([
        this.prisma.verifiableCredentials.update({
          where: { id: id },
          data: {
            status: 'REVOKED',
            statusListSynced: false,
            updated_at: new Date(), // when it became pending, for the stale-revocation alert
          },
        }),
        // an already revoked credential changed nothing, so it adds no history
        ...(before.status !== VCStatus.REVOKED
          ? [
            this.prisma.credentialStatusEvents.create({
              data: {
                credentialId: id,
                action: 'REVOKE',
                fromStatus: before.status,
                toStatus: VCStatus.REVOKED,
                reasonCode,
                note,
              },
            }),
          ]
          : []),
      ]);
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
      return { credential, previousStatus: before.status };
    } catch (err) {
      this.logger.error('Error revoking/soft deleting the credential: ', err);
      if (err instanceof HttpException && err.getStatus() < 500) throw err;
      throw new InternalServerErrorException('Error deleting the credential.');
    }
  }

  // The reasons a caller may give for an action: the active rows of the
  // StatusReasons table, in their display order.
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

  // A reason code that is active for the action is required, so every change in
  // the history says why in a form that can be counted. The note is optional
  // free text for detail ("OTHER" has nowhere else to say what the reason was).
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

  // SUSPEND: ISSUED -> SUSPENDED, REINSTATE: SUSPENDED -> ISSUED. A revoked
  // credential never leaves REVOKED, here or anywhere else.
  // The state change and its history entry are written in one transaction. The
  // state change only applies if the credential is still in the state we
  // checked, so two requests racing cannot both succeed. The suspension list
  // catches up right after, and through the sync worker if that fails.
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

  // Serves the signed StatusList/RevocationList2020 credential so verifiers can
  // check revocation without contacting the issuer's DB (P0.6).
  async getStatusListCredential(id: string) {
    const signed = await this.statusListService.getStatusListCredential(id);
    if (!signed) throw new NotFoundException('Status list credential not found');
    return signed;
  }

  // The W3C list plus its cache headers' inputs (ETag, ttl).
  async getStatusListCredentialWithMeta(id: string) {
    const result = await this.statusListService.getStatusListCredentialWithMeta(id);
    if (!result) throw new NotFoundException('Status list credential not found');
    return result;
  }

  // The same list as an IETF Token Status List token (statuslist+jwt).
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
