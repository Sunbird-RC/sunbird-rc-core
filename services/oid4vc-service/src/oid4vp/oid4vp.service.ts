import {
  BadRequestException,
  ForbiddenException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import * as crypto from 'crypto';
import { SESSION_STORE, SessionStore } from '../session/session-store.interface';
import { IdentityClient } from '../clients/identity.client';
import { CredentialsClient } from '../clients/credentials.client';
import { TokenService } from '../oid4vci/token.service';
import { SD_JWT } from '../oid4vci/format.util';
import { DcqlService } from './dcql.service';
import { PexService } from './pex.service';
import { resolveJsonPath } from './jsonpath.util';
import { loadConfig } from '../config/configuration';
import * as jose from 'jose';
import * as bs58 from 'bs58';
import { buildSessionTranscript, verifyMdocPresentation } from './mdoc-presentation.util';
import { VP_ERROR_CODES, VpError, VpErrorCode, cleanDescription, withCode } from './vp-error';
import {
  resolveSelfContainedDidToJwk,
  isSelfContainedDid,
  jwkPublicKeyEquals,
} from '../utils/self-contained-did.util';

interface VpTxn {
  queryMode: 'dcql' | 'pex';
  dcqlQuery?: any;
  presentationDefinition?: any;
  nonce: string;
  state: string;
  status: 'pending' | 'verified' | 'failed';
  result?: any;
}

// Verifier-facing per-credential summary returned by GET /vp/status/:id.
// `status` is NOT_CHECKED unless the credentials-service verify call actually
// evaluated revocation (formats with no revocation mechanism never do).
interface CredentialReport {
  queryId: string | null;
  format: string;
  issuer: string | null;
  type: string | null;
  validFrom: string | null;
  validUntil: string | null;
  checks: {
    signature: 'OK' | 'FAILED';
    validity: 'OK' | 'FAILED';
    status: 'OK' | 'FAILED' | 'NOT_CHECKED';
  };
  error?: string;
  errorCode?: VpErrorCode;
}

interface ExtractedCredential {
  raw: any;
  types: string[];
  vct?: string;
  format: string;
  claims: Record<string, any>;
  subjectId?: string;
  issuer?: string;
}

const issuerId = (i: any): string | undefined => (typeof i === 'string' ? i : i?.id);

// Which of the three client_id / signing shapes a given request object was
// built in. Drives both the GET /vp/request-object/:id content-type and the
// client_id/response_uri invariant checked in submitResponse().
type VpRequestMode = 'signed' | 'unsigned' | 'legacy';

// OID4VP verifier-role orchestration. Owns the VP transaction state and runs
// the full presentation validation chain, delegating VC signature checks to
// credentials-service and DID resolution to identity-service.
@Injectable()
export class Oid4vpService {
  private readonly logger = new Logger(Oid4vpService.name);
  private readonly config = loadConfig();

  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly identity: IdentityClient,
    private readonly credentials: CredentialsClient,
    private readonly tokens: TokenService,
    private readonly dcql: DcqlService,
    private readonly pex: PexService,
  ) {}

  // client_id / scheme history, condensed from live interop testing against
  // wallets implementing OID4VP drafts of varying vintage:
  //  1. Signed JAR with a `did:` client_id → rejected by wallets that don't
  //     support the `did` client_id prefix scheme.
  //  2. Unsigned, OID4VP-1.0-final-style prefixed client_id
  //     (`redirect_uri:${responseUri}`) → rejected by wallets targeting an
  //     OLDER OID4VP draft where `client_id_scheme` is a SEPARATE request
  //     parameter and `client_id` itself is unprefixed (final-1.0 dropped
  //     that field in favor of the prefix-in-client_id convention, which
  //     such wallets don't yet implement).
  // Resolution: default to the spec-correct draft-23/1.0 shape (prefixed
  // client_id, signed JAR via a `did:` client_id) and keep the older
  // separate-`client_id_scheme` shape available behind
  // OID4VP_LEGACY_CLIENT_ID_SCHEME — same compat-flag pattern as
  // DRAFT13_COMPAT_MODE on the OID4VCI side.
  //
  // The redirect_uri client_id scheme MUST NOT be used with a signed request
  // object, so the mode (and therefore which client_id shape is emitted) has
  // to be picked here, before the client_id is baked into the QR deep link —
  // not negotiated later on the GET.
  private async buildRequestObject(
    responseUri: string,
    nonce: string,
    state: string,
    queryPayload: Record<string, any>,
    signed: boolean,
  ): Promise<{ mode: VpRequestMode; clientId: string; payload: any; jws?: string }> {
    if (this.config.vpLegacyClientIdScheme) {
      const payload = {
        client_id: responseUri,
        client_id_scheme: 'redirect_uri',
        response_type: 'vp_token',
        response_mode: 'direct_post',
        response_uri: responseUri,
        nonce,
        state,
        ...queryPayload,
      };
      return { mode: 'legacy', clientId: payload.client_id, payload };
    }

    const clientId = `redirect_uri:${responseUri}`;
    const basePayload = {
      client_id: clientId,
      response_type: 'vp_token',
      response_mode: 'direct_post',
      response_uri: responseUri,
      nonce,
      state,
      ...queryPayload,
    };

    if (!signed) {
      return { mode: 'unsigned', clientId, payload: basePayload };
    }

    // Signing means the wallet must resolve client_id's DID to verify the JAR.
    // An explicit VERIFIER_DID is the operator's deliberate choice and is used
    // as-is. Otherwise we fall back to the issuer DID (from ISSUER_DID, or
    // auto-provisioned at boot by token.service.ts's onModuleInit) — but ONLY
    // if it's did:web. Both fallbacks are routinely did:rcw, identity-service's
    // own method, resolvable only from its DB: confirmed live that signing with
    // a did:rcw makes every presentation fail with "unsupported client_id
    // prefix" as soon as a real wallet tries to verify. Better to refuse than
    // to emit a signed request no wallet can trust.
    const issuerDid = this.tokens.getIssuerDid();
    const verifierDid =
      this.config.verifierDid || (issuerDid?.startsWith('did:web:') ? issuerDid : undefined);
    if (!verifierDid) {
      throw new InternalServerErrorException(
        'OID4VP_SIGN_REQUEST is enabled but no externally-resolvable verifier DID is ' +
          `configured (issuer DID is ${issuerDid || 'unset'}; a did:rcw is resolvable only ` +
          'by identity-service itself, so no wallet could verify the request object) — set ' +
          'VERIFIER_DID to a did:web, or set OID4VP_SIGN_REQUEST=false / ' +
          'OID4VP_LEGACY_CLIENT_ID_SCHEME=true',
      );
    }
    const didClientId = `did:${verifierDid.replace(/^did:/, '')}`;
    const signedPayload = {
      ...basePayload,
      client_id: didClientId,
      iss: didClientId,
      aud: 'https://self-issued.me/v2',
      exp: Math.floor(Date.now() / 1000) + this.config.ttl.vpTxn,
    };
    const jws = await this.identity.signJwt(verifierDid, signedPayload, {
      kid: `${verifierDid}#key-0`,
      typ: 'oauth-authz-req+jwt',
    });
    return { mode: 'signed', clientId: didClientId, payload: signedPayload, jws };
  }

  // Verifier creates a presentation request — DCQL or PEX, mutually exclusive.
  async createRequest(body: {
    dcql_query?: any;
    presentation_definition?: any;
    signed?: boolean;
    client_metadata?: any;
  }) {
    const hasDcql = !!body?.dcql_query;
    const hasPex = !!body?.presentation_definition;
    if (hasDcql === hasPex) {
      throw new BadRequestException('exactly one of dcql_query or presentation_definition is required');
    }
    const queryMode: 'dcql' | 'pex' = hasDcql ? 'dcql' : 'pex';
    const queryPayload = {
      ...(hasDcql ? { dcql_query: body.dcql_query } : { presentation_definition: body.presentation_definition }),
      ...(body.client_metadata ? { client_metadata: body.client_metadata } : {}),
    };

    const id = uuid();
    const nonce = crypto.randomBytes(24).toString('base64url');
    const state = crypto.randomBytes(16).toString('base64url');
    const responseUri = `${this.config.publicUrl}/vp/response`;

    const signed = body.signed ?? this.config.vpSignRequest;
    const { mode, clientId, payload, jws } = await this.buildRequestObject(
      responseUri,
      nonce,
      state,
      queryPayload,
      signed,
    );

    const txn: VpTxn = {
      queryMode,
      ...(hasDcql ? { dcqlQuery: body.dcql_query } : { presentationDefinition: body.presentation_definition }),
      nonce,
      state,
      status: 'pending',
    };
    await this.store.set(
      `oid4vp:txn:${id}`,
      { ...txn, requestObject: payload, requestObjectJws: jws, requestMode: mode, clientId, responseUri },
      this.config.ttl.vpTxn,
    );
    // index by state so direct_post can find the txn
    await this.store.set(`oid4vp:state:${state}`, { id }, this.config.ttl.vpTxn);

    const requestUri = `${this.config.publicUrl}/vp/request-object/${id}`;
    const link =
      mode === 'signed'
        ? `openid4vp://authorize?client_id=${encodeURIComponent(clientId)}&request=${encodeURIComponent(jws!)}`
        : `openid4vp://authorize?${new URLSearchParams(
            Object.fromEntries(
              Object.entries(payload).map(([k, v]) => [k, typeof v === 'string' ? v : JSON.stringify(v)]),
            ),
          ).toString()}`;

    return { transaction_id: id, request_uri: requestUri, qr_data: link };
  }

  async getRequestObject(id: string): Promise<{ mode: VpRequestMode; body: any; contentType: string }> {
    const txn = await this.store.get<any>(`oid4vp:txn:${id}`);
    if (!txn) throw new NotFoundException('VP request not found or expired');
    if (txn.requestMode === 'signed') {
      return { mode: 'signed', body: txn.requestObjectJws, contentType: 'application/oauth-authz-req+jwt' };
    }
    return { mode: txn.requestMode, body: txn.requestObject, contentType: 'application/json' };
  }

  // direct_post: wallet submits the vp_token. Runs the validation chain.
  async submitResponse(body: Record<string, any>) {
    const state = body.state;
    if (!state) throw new BadRequestException('missing state');
    const idx = await this.store.get<{ id: string }>(`oid4vp:state:${state}`);
    if (!idx) throw new BadRequestException('unknown or expired state');
    const key = `oid4vp:txn:${idx.id}`;
    const txn = await this.store.get<any>(key);
    if (!txn || txn.status !== 'pending') {
      throw new BadRequestException('transaction not pending');
    }

    // The redirect_uri client_id scheme's only authentication is that
    // client_id names the exact endpoint the response is posted back to —
    // nothing else establishes verifier identity for unsigned/legacy
    // requests. Nothing previously re-checked that invariant at response
    // time, so a stored txn with a doctored client_id/response_uri pairing
    // would have gone unnoticed.
    if (txn.requestMode !== 'signed') {
      const expectedClientId =
        txn.requestMode === 'legacy' ? txn.responseUri : `redirect_uri:${txn.responseUri}`;
      if (txn.clientId !== expectedClientId) {
        throw new BadRequestException('client_id/response_uri invariant violated');
      }
    }

    // The wallet may answer with an error instead of a presentation (OpenID4VP
    // error response), e.g. access_denied when the holder declines. That is a
    // complete, valid answer: record it as the wallet's error and acknowledge
    // it, rather than failing it as a malformed presentation.
    if (body.error && !body.vp_token) {
      const code = /^[A-Za-z0-9_.-]{1,64}$/.test(String(body.error)) ? String(body.error) : 'invalid_wallet_error';
      const detail = cleanDescription(body.error_description);
      const result = {
        verified: false,
        checks: {},
        walletError: code,
        error: detail ? `${code}: ${detail}` : code,
        // A holder's decline gets the stable code the web verifier keys on.
        ...(code === 'access_denied' ? { errorCode: 'PRESENTATION_DECLINED' } : {}),
        ...(code === 'access_denied' && detail ? { errorDetail: detail } : {}),
      };
      await this.store.set(key, { ...txn, status: 'failed', result }, this.config.ttl.vpTxn);
      this.logger.log(`VP transaction answered with wallet error: ${code}`);
      return { redirect_uri: null, status: 'ok' };
    }

    const checks: Record<string, string> = {};
    const credentialReports: CredentialReport[] = [];
    try {
      if (!body.vp_token) {
        throw new VpError('MALFORMED_CREDENTIAL', 'missing vp_token');
      }

      let holderDid: string | undefined;
      const presented: Array<any> = [];
      let matched: Record<string, any> = {};

      if (txn.queryMode === 'pex') {
        const vpTokenArr = this.normalizePexVpToken(body.vp_token);
        let submission = body.presentation_submission;
        if (typeof submission === 'string') {
          try {
            submission = JSON.parse(submission);
          } catch {
            throw new VpError('MALFORMED_CREDENTIAL', 'presentation_submission is not valid JSON');
          }
        }
        if (!submission || !Array.isArray(submission.descriptor_map)) {
          throw new VpError('MALFORMED_CREDENTIAL', 'missing or invalid presentation_submission');
        }

        const descriptors = txn.presentationDefinition?.input_descriptors || [];
        for (const dm of submission.descriptor_map) {
          const descriptor = descriptors.find((d: any) => d.id === dm.id);
          if (!descriptor) throw new VpError('MALFORMED_CREDENTIAL', `unknown descriptor id '${dm.id}' in presentation_submission`);
          const resolved = this.resolveDescriptorMapEntry(vpTokenArr, dm);
          const { presented: push, holderDid: hd } = await this.verifyPresentationEntry(
            resolved.value,
            resolved.format,
            txn,
            body,
            checks,
            dm.id ?? null,
            credentialReports,
          );
          presented.push(...push);
          if (!holderDid && hd) holderDid = hd;
        }

        const pexResult = this.pex.evaluate(txn.presentationDefinition, presented);
        if (!pexResult.satisfied) throw new VpError('CLAIMS_NOT_SATISFIED', `PEX not satisfied: ${pexResult.reason}`);
        checks.pex = 'OK';
        matched = pexResult.matched;
      } else {
        let vpToken = body.vp_token;

        // direct_post sends the Authorization Response as
        // application/x-www-form-urlencoded (OID4VP §Response Mode
        // "direct_post"), so `vp_token` arrives as a JSON-encoded STRING, not
        // a pre-parsed object — Fastify's form parser has no notion of a
        // nested JSON value. A real wallet's POST body has
        // `vp_token: '{"q":["..."]}'` (a string); JSON.parse it before
        // treating it as the DCQL-keyed object.
        if (typeof vpToken === 'string') {
          try {
            vpToken = JSON.parse(vpToken);
          } catch {
            throw new VpError('MALFORMED_CREDENTIAL', 'vp_token is not valid JSON');
          }
        }

        // Per OID4VP §Response Parameters, `vp_token` is a JSON object keyed
        // by the DCQL credential query `id`, each value an array of
        // Presentations — NOT a bare JWT or an array of JWTs. A real
        // wallet's response is `{ [queryId]: [presentation, ...] }`;
        // treating the whole object as a single JWT-VP instead throws a
        // token/header parsing error before any per-credential parsing even
        // starts.
        if (typeof vpToken !== 'object' || Array.isArray(vpToken)) {
          throw new VpError(
            'MALFORMED_CREDENTIAL',
            "vp_token must be a DCQL-keyed object of the form { [queryId]: [presentation, ...] }",
          );
        }

        const dcqlCredentials = txn.dcqlQuery?.credentials || [];
        if (!dcqlCredentials.length) throw new Error('txn has no DCQL credential queries');

        for (const cq of dcqlCredentials) {
          const entries = vpToken[cq.id];
          if (!Array.isArray(entries) || !entries.length) {
            throw new VpError('CLAIMS_NOT_SATISFIED', `no presentation submitted for query '${cq.id}'`);
          }
          const { presented: push, holderDid: hd } = await this.verifyPresentationEntry(
            entries[0],
            cq.format,
            txn,
            body,
            checks,
            cq.id ?? null,
            credentialReports,
          );
          presented.push(...push);
          if (!holderDid && hd) holderDid = hd;
        }

        const dcqlResult = this.dcql.evaluate(txn.dcqlQuery, presented, {
          rejectUnrequestedDisclosures: this.config.rejectUnrequestedDisclosures,
        });
        if (!dcqlResult.satisfied) throw new VpError('CLAIMS_NOT_SATISFIED', `DCQL not satisfied: ${dcqlResult.reason}`);
        checks.dcql = 'OK';
        matched = dcqlResult.matched;
      }

      // Store the result. `algs` carries the signature algorithms observed on
      // each presentation, for verifiers enforcing an algorithm policy.
      const algs = [...new Set(presented.flatMap((p: any) => p.algs || []))];
      // 'OK' only if credentials-service really evaluated revocation for every
      // credential (it omits `revoked` otherwise; mdoc never has it).
      checks.revocation = credentialReports.some((r) => r.checks.status === 'NOT_CHECKED') ? 'NOT_CHECKED' : 'OK';
      const result = {
        verified: true,
        checks,
        claims: matched,
        holderDid,
        credentials: credentialReports,
        ...(algs.length ? { algs } : {}),
      };
      await this.store.set(key, { ...txn, status: 'verified', result }, this.config.ttl.vpTxn);
      return { redirect_uri: null, status: 'ok' };
    } catch (err) {
      this.logger.warn(`VP verification failed: ${err}`);
      if (err instanceof VpError && err.code === 'EXPIRED') checks.expiry = 'NOK';
      const result = { verified: false, checks, error: `${err}` };
      const errorCode = err instanceof VpError ? err.code : undefined;
      await this.store.set(
        key,
        {
          ...txn,
          status: 'failed',
          result: {
            ...result,
            ...(errorCode ? { errorCode } : {}),
            credentials: credentialReports,
          },
        },
        this.config.ttl.vpTxn,
      );
      throw new ForbiddenException(result);
    }
  }

  // Verifies one presented entry (one credential/presentation, already
  // resolved from either a DCQL credential-query slot or a PEX
  // descriptor_map entry) and returns the presented[]-shaped items it
  // yields plus any holder DID it establishes. Shared by both query modes —
  // the per-format checks below don't care which query language selected
  // this entry.
  private async verifyPresentationEntry(
    entry: any,
    format: string,
    txn: any,
    body: any,
    checks: Record<string, string>,
    queryId: string | null,
    reports: CredentialReport[],
  ): Promise<{ presented: any[]; holderDid?: string }> {
    if (format === 'mso_mdoc') {
      // mso_mdoc presentation: the entry is a base64url CBOR DeviceResponse,
      // not a JWT-VP wrapper — a genuinely different wire shape from the
      // other formats (see mdoc-presentation.util.ts).
      const mdocGeneratedNonce = body.mdoc_generated_nonce;
      if (!mdocGeneratedNonce) throw new VpError('MALFORMED_CREDENTIAL', 'missing mdoc_generated_nonce');
      const clientId = txn.requestObject?.client_id;
      const responseUri = txn.requestObject?.response_uri;
      const transcript = buildSessionTranscript(mdocGeneratedNonce, clientId, responseUri, txn.nonce);
      const mdocResult = await verifyMdocPresentation(entry, transcript);
      if (!mdocResult.verified) throw new VpError(mdocResult.code ?? 'SIGNATURE_INVALID', `mdoc presentation invalid: ${mdocResult.error}`);
      if (!mdocResult.documents.length) throw new VpError('MALFORMED_CREDENTIAL', 'no documents in mdoc presentation');

      // @auth0/mdl's Verifier.verify() already covers, in one call: the
      // issuer's COSE signature + per-item digests (credentialSignatures),
      // and the device's COSE signature against deviceKeyInfo.deviceKey
      // computed over the session transcript we built from txn.nonce
      // (holderSignature + nonce + holderBinding all at once — a mismatch
      // in ANY of client_id/response_uri/nonce produces different
      // transcript bytes than what the wallet actually signed over, so
      // Verifier.verify() fails there instead of a separate explicit check).
      checks.holderSignature = 'OK';
      checks.nonce = 'OK';
      checks.credentialSignatures = 'OK';
      checks.holderBinding = 'OK';
      for (const doc of mdocResult.documents) {
        reports.push({
          queryId,
          format: 'mso_mdoc',
          issuer: null,
          type: doc.docType ?? null,
          validFrom: doc.validFrom ?? null,
          validUntil: doc.validUntil ?? null,
          checks: { signature: 'OK', validity: 'OK', status: 'NOT_CHECKED' },
        });
      }
      return {
        presented: mdocResult.documents.map((doc) => ({
          types: [],
          docType: doc.docType,
          format: 'mso_mdoc',
          claims: doc.claims,
        })),
      };
    }

    if (format === 'dc+sd-jwt' || format === 'vc+sd-jwt') {
      // The Presentation *is* the SD-JWT+KB compact string directly — there
      // is no outer VP-JWT wrapper for this format. The Key Binding JWT
      // trailing it carries the `nonce`/`aud` that prove holder binding +
      // replay protection (OID4VP "IETF SD-JWT VC" Presentation Response).
      // Delegate that whole check to credentials-service, which already
      // implements it end-to-end via identity-service's verifySdJwt (issuer
      // signature, disclosure digests, KB-JWT signature against the
      // issuer-embedded `cnf.jwk`, and nonce/aud) — the same call path
      // already used for issuance-time PoP, just with challenge/domain now
      // supplied.
      const verifyRes = await this.credentials.verify(entry, {
        challenge: txn.nonce,
        domain: txn.clientId,
      });
      const [parsed] = this.extractCredentials({ verifiableCredential: [entry] });
      if (!parsed) throw new VpError('MALFORMED_CREDENTIAL', 'unable to parse SD-JWT claims');
      this.gateCredential(
        parsed,
        verifyRes,
        queryId,
        reports,
        'SD-JWT+KB presentation invalid (signature, nonce, or audience)',
      );
      checks.holderSignature = 'OK';
      checks.nonce = 'OK';
      checks.audience = 'OK';
      checks.credentialSignatures = 'OK';
      checks.holderBinding = 'OK';
      checks.expiry = 'OK';

      // Report which algorithms were actually used, so a verifier can hold
      // an algorithm allowlist. The signatures are verified above and in
      // credentials-service; without surfacing the `alg` here, a relying
      // party has no way to see it and any algorithm policy it claims to
      // enforce would be a control that does nothing.
      return {
        presented: [
          {
            types: parsed.types,
            vct: parsed.vct,
            format,
            claims: parsed.claims,
            algs: this.presentationAlgs(entry),
            // Carried through, not recomputed: the over-disclosure check needs
            // what the holder actually revealed in the `~` segments, and
            // `claims` is a merged view that also contains the signed payload's
            // registered claims. Omitting this silently disables the check —
            // every SD-JWT presentation, DCQL or PEX, passes through here.
            disclosedNames: parsed.disclosedNames,
          },
        ],
        holderDid: parsed.subjectId,
      };
    }

    // jwt_vc_json / ldp_vc: the Presentation is itself a Verifiable
    // Presentation carrying its own nonce/aud (JWT-VP) or challenge/domain
    // (LD-proof VP), wrapping the embedded credential(s).
    if (typeof entry === 'string') {
      let vpHeader: any;
      let vpClaims: any;
      try {
        vpHeader = jose.decodeProtectedHeader(entry);
        vpClaims = jose.decodeJwt(entry);
      } catch (e) {
        throw withCode(e, 'MALFORMED_CREDENTIAL');
      }

      const holderKid = vpHeader.kid as string;
      let entryHolderDid = holderKid ? holderKid.split('#')[0] : vpClaims.iss;
      let holderPublicJwk: any = vpHeader.jwk as any;

      // did:jwk wallets commonly sign with an inline `jwk` header and no
      // `kid`/`iss`, or a self-contained `did:jwk:...` DID; others present
      // with the `did:key` they bound at issuance. Neither is resolvable
      // via identity-service's registry, which only knows its own DB plus
      // did:web (see did.service.ts resolveDID: any other method 404s).
      // Both methods are deterministic by spec — the public key is
      // embedded in the identifier — so resolve locally instead of
      // round-tripping to identity-service. Mirrors the same fallback
      // applied to the issuance-side PoP check in pop.service.ts.
      //
      // An inline `jwk` header is self-asserted; if `kid`/`iss` also
      // claims a holder DID, that DID's actual key — not the header —
      // must be trusted. Verify the two agree for self-contained DIDs;
      // reject an inline jwk alongside any registry-resolved DID method
      // outright, since its real key can only come from resolution.
      // Otherwise the holder-binding check below (subjectId ===
      // entryHolderDid) compares the embedded VC's subject against a DID
      // the presenter never actually proved control of.
      if (holderPublicJwk && entryHolderDid) {
        if (isSelfContainedDid(entryHolderDid)) {
          if (!jwkPublicKeyEquals(resolveSelfContainedDidToJwk(entryHolderDid), holderPublicJwk)) {
            throw new VpError('HOLDER_BINDING_FAILED', 'holder DID does not match inline jwk header');
          }
        } else {
          throw new VpError('HOLDER_BINDING_FAILED', 'inline jwk header not permitted alongside a registry-resolved holder DID');
        }
      }
      if (!holderPublicJwk) {
        holderPublicJwk = resolveSelfContainedDidToJwk(entryHolderDid);
      }
      if (!holderPublicJwk) {
        let holderDidDoc: any;
        try {
          holderDidDoc = await this.identity.resolveDID(entryHolderDid);
        } catch (e) {
          throw withCode(e, 'HOLDER_BINDING_FAILED');
        }
        const holderVm = (holderDidDoc.verificationMethod || []).find(
          (m: any) => (holderKid ? m.id === holderKid : true) && m.publicKeyJwk,
        );
        if (!holderVm) throw new VpError('HOLDER_BINDING_FAILED', 'holder key not resolvable');
        holderPublicJwk = holderVm.publicKeyJwk;
      }
      if (!entryHolderDid) {
        entryHolderDid = `did:jwk:${Buffer.from(JSON.stringify(holderPublicJwk)).toString('base64url')}`;
      }
      try {
      const holderKey = await jose.importJWK(holderPublicJwk, (vpHeader.alg as string) || 'ES256');
      await jose.compactVerify(entry, holderKey);
      } catch (e) {
        // The VP's own signature is the holder's proof of possession.
        throw withCode(e, 'HOLDER_BINDING_FAILED');
      }
      checks.holderSignature = 'OK';

      if (vpClaims.nonce !== txn.nonce) throw new VpError('NONCE_MISMATCH', 'nonce mismatch');
      checks.nonce = 'OK';

      // A VP token bound to a different verifier's client_id (e.g. replayed
      // against this endpoint after being obtained by another relying
      // party) must be rejected here — the request's own client_id is the
      // only value that anchors "who this presentation was made to".
      const aud = vpClaims.aud;
      const audMatches = Array.isArray(aud) ? aud.includes(txn.clientId) : aud === txn.clientId;
      if (!audMatches) throw new VpError('NONCE_MISMATCH', 'audience mismatch');
      checks.audience = 'OK';

      const vp = vpClaims.vp || vpClaims;
      const embedded = this.extractCredentials(vp);
      if (!embedded.length) throw new VpError('MALFORMED_CREDENTIAL', 'no verifiable credentials in VP');

      // Per-VC signature verify (delegated) + holder binding + status.
      //
      // Deliberately NOT passing {challenge: txn.nonce, domain: ...} here.
      // That was found live to break every ldp_vc presentation: the embedded
      // VC's proof is a static assertion signature created once at issuance
      // time, long before this (or any) presentation's nonce existed, so
      // credentials-service's checkChallengeDomain() would require an
      // impossible match and always fail proof:'OK'. Replay/freshness
      // protection for the PRESENTATION is already correctly enforced above
      // (the JWT-VP wrapper's own `nonce` claim check) — passing the
      // presentation's nonce down into the embedded credential's own
      // signature check applies that protection at the wrong layer.
      const presented: any[] = [];
      for (const vc of embedded) {
        const verifyRes = await this.credentials.verify(vc.raw);
        this.gateCredential(vc, verifyRes, queryId, reports);

        // holder binding: subject id must equal the VP signer. Fail closed
        // (rather than skip) when the embedded VC carries no subject id at
        // all — otherwise a credential with no credentialSubject.id/sub
        // would silently report holderBinding: 'OK' with nothing actually
        // compared.
        const subjectId = vc.claims?.id || vc.claims?.sub || vc.subjectId;
        if (!subjectId || subjectId !== entryHolderDid) {
          throw new VpError('HOLDER_BINDING_FAILED', 'holder binding failed: missing or mismatched subject id');
        }
        presented.push({
          types: vc.types,
          vct: vc.vct,
          format: vc.format,
          claims: vc.claims,
        });
      }
      checks.credentialSignatures = 'OK';
      checks.holderBinding = 'OK';
      checks.expiry = 'OK';
      return { presented, holderDid: entryHolderDid };
    }

    // ldp_vc as a full Data Integrity VerifiablePresentation object — `entry`
    // is the VP wrapper, not the credential (confirmed live against a real
    // wallet: it submits { type: ['VerifiablePresentation'], holder,
    // verifiableCredential: [...], proof: { challenge, domain, proofPurpose:
    // 'authentication', ... } }). The VP's own holder-binding proof carries
    // challenge/domain; each embedded VC has its own separate (static,
    // issuance-time, no challenge/domain) assertion proof — same split the
    // jwt_vc_json/ldp_vc-JWT branch above already applies via extractCredentials().
    if (!entry || typeof entry !== 'object') {
      throw new VpError('MALFORMED_CREDENTIAL', 'presentation must be a compact string or a JSON object');
    }
    const holderDid: string | undefined = (
      typeof entry.holder === 'string' ? entry.holder : entry.holder?.id
    )?.split('#')[0];
    const proof = entry?.proof || {};
    if (proof.challenge && proof.challenge !== txn.nonce) throw new VpError('NONCE_MISMATCH', 'nonce mismatch');
    if (proof.domain && proof.domain !== txn.clientId) throw new VpError('NONCE_MISMATCH', 'audience mismatch');
    checks.nonce = 'OK';
    checks.audience = 'OK';

    // Verifies the VP's OWN proof (holder-binding, `authentication` purpose)
    // — not any embedded VC's assertion proof.
    const vpVerifyRes = await this.credentials.verify(entry, {
      challenge: txn.nonce,
      domain: txn.clientId,
    });
    if (vpVerifyRes?.checks?.[0]?.proof !== 'OK') {
      // No verdict at all (credentials-service unreachable): not a binding failure.
      if (!vpVerifyRes?.checks?.length && vpVerifyRes?.errors?.length && !vpVerifyRes.errors[0]?.code) {
        throw new Error('presentation verification could not be completed');
      }
      throw new VpError('HOLDER_BINDING_FAILED', 'ldp_vc presentation invalid');
    }
    checks.holderSignature = 'OK';

    const embedded = this.extractCredentials(entry);
    if (!embedded.length) throw new VpError('MALFORMED_CREDENTIAL', 'no verifiable credentials in VP');

    const presented: any[] = [];
    for (const vc of embedded) {
      // Deliberately NOT passing {challenge, domain} here — same reasoning
      // as the jwt_vc_json/ldp_vc-JWT branch above: the embedded VC's proof
      // is a static assertion signature from issuance time, long before this
      // presentation's nonce existed.
      const verifyRes = await this.credentials.verify(vc.raw);
      this.gateCredential(vc, verifyRes, queryId, reports);

      const subjectId = vc.claims?.id || vc.claims?.sub || vc.subjectId;
      if (!subjectId || subjectId !== holderDid) {
        throw new VpError('HOLDER_BINDING_FAILED', 'holder binding failed: missing or mismatched subject id');
      }
      presented.push({
        types: vc.types,
        vct: vc.vct,
        format: vc.format,
        claims: vc.claims,
        // The whole (verified) credential, so a PEX field can reach `type`/`issuer`.
        credential: vc.raw,
        // The holder's VP signature and this credential's issuer signature, for
        // verifiers enforcing an algorithm allowlist — same purpose as SD-JWT's.
        algs: [...new Set([...this.ldpProofAlgs(proof), ...this.ldpProofAlgs(vc.raw?.proof)])],
      });
    }
    checks.credentialSignatures = 'OK';
    checks.holderBinding = 'OK';
    checks.expiry = 'OK';
    return { presented, holderDid };
  }

  // PEX's vp_token wire shape differs from DCQL's: with exactly one
  // presentation, vp_token is the raw presentation itself — for
  // string-shaped formats (compact JWT-VP, SD-JWT+KB, base64url mdoc) that
  // means it is NOT JSON at all, so JSON.parse failing here means "bare
  // compact-string presentation," not an error (unlike DCQL's vp_token,
  // which is always a JSON-encoded object).
  private normalizePexVpToken(raw: any): any[] {
    let v = raw;
    if (typeof v === 'string') {
      try {
        v = JSON.parse(v);
      } catch {
        return [raw];
      }
    }
    return Array.isArray(v) ? v : [v];
  }

  // Resolves one presentation_submission descriptor_map entry (path +
  // optional path_nested chain) against the normalized vp_token array.
  private resolveDescriptorMapEntry(vpTokenArr: any[], dm: any): { value: any; format: string } {
    let value = this.resolveTopLevelPath(vpTokenArr, dm.path);
    if (value === undefined) throw new VpError('MALFORMED_CREDENTIAL', `presentation_submission path '${dm.path}' did not resolve`);
    let format = dm.format;
    let nested = dm.path_nested;

    if (format === 'ldp_vp') return { value, format: 'ldp_vc' };

    // ponytail: no depth cap beyond the chain's own length — a definition
    // author controls their own definition's nesting depth.
    while (nested) {
      if (format === 'mso_mdoc' || format === 'vc+sd-jwt' || format === 'dc+sd-jwt') {
        throw new VpError('UNSUPPORTED_FORMAT', `path_nested is not supported for format '${format}'`);
      }
      const decoded = this.decodeForTraversal(value);
      value = resolveJsonPath(decoded, nested.path);
      if (value === undefined) throw new VpError('MALFORMED_CREDENTIAL', `presentation_submission path_nested '${nested.path}' did not resolve`);
      format = nested.format || format;
      nested = nested.path_nested;
    }
    return { value, format };
  }

  // descriptor_map[].path only ever needs to index the top-level vp_token
  // array — `$` for the single-presentation case, `$[n]` for the multiple
  // case. Deeper paths belong to path_nested, resolved separately against
  // the presentation's own decoded content.
  private resolveTopLevelPath(vpTokenArr: any[], path: string): any {
    if (path === '$') return vpTokenArr[0];
    const m = /^\$\[(\d+)\]$/.exec(path);
    if (m) return vpTokenArr[Number(m[1])];
    throw new VpError('MALFORMED_CREDENTIAL', `unsupported presentation_submission path: ${path}`);
  }

  // Decodes one layer of a W3C VP wrapper so path_nested can descend into
  // its embedded credentials — compact JWT-VP -> its claims payload, plain
  // ldp_vc VP object -> itself. mso_mdoc/SD-JWT+KB are rejected before
  // reaching here (path_nested doesn't apply to non-VP-wrapping formats).
  private decodeForTraversal(entry: any): any {
    if (typeof entry === 'string') {
      let claims: any;
      try {
        claims = jose.decodeJwt(entry);
      } catch (e) {
        throw withCode(e, 'MALFORMED_CREDENTIAL');
      }
      return claims.vp || claims;
    }
    return entry;
  }

  // The signature / status / validity gate for one credential: records its
  // verifier-facing report (even on failure) and throws a coded VpError on the
  // first failure. `verifyRes` is credentials-service's whole /verify response;
  // its expired / validFrom verdicts (with its VERIFY_CLOCK_SKEW_SECONDS) are
  // used as-is. Status follows its `statusCheck`: FAILED (revoked or suspended)
  // rejects; NOT_CHECKED passes only when credentials-service's status policy
  // accepted it, and then the report shows NOT_CHECKED. A credentials-service
  // from before `statusCheck` existed is read through `checks.revoked`.
  private gateCredential(
    vc: ExtractedCredential,
    verifyRes: any,
    queryId: string | null,
    reports: CredentialReport[],
    signatureError = 'embedded VC signature invalid',
  ): void {
    const c = verifyRes?.checks?.[0] || {};
    const signatureOk = c.proof === 'OK';
    const sc = verifyRes?.statusCheck;
    const revoked = sc ? sc.result === 'FAILED' || c.revoked === 'NOK' : c.revoked === 'NOK';
    const suspended = !!sc?.details?.some((d: any) => d.purpose === 'suspension' && d.result === 'FAILED');
    const statusOk = revoked ? false : sc ? sc.result === 'OK' : c.revoked === 'OK';
    const statusRejected = !revoked && !statusOk && !!sc && sc.accepted !== true;
    const expired = c.expired === 'NOK';
    const notYetValid = c.validFrom === 'NOK';
    const reportedCode = verifyRes?.errors?.[0]?.code;
    const reported: VpErrorCode | undefined = (VP_ERROR_CODES as readonly string[]).includes(reportedCode)
      ? reportedCode
      : undefined;
    // An error with no code and no key-binding verdict is credentials-service (or the
    // network to it) failing, not a verdict on the credential: it gets no errorCode.
    const unavailable = !signatureOk && c.replay !== 'NOK' && !reportedCode && !!verifyRes?.errors?.length;
    // Validity before signature: the VC library also fails the proof of an
    // expired credential, and "expired" is the reason the holder can act on.
    const failure: { message: string; code?: VpErrorCode } | null = expired
      ? { message: 'embedded VC expired', code: 'EXPIRED' }
      : notYetValid
        ? { message: 'embedded VC not yet valid', code: 'NOT_YET_VALID' }
        : unavailable
          ? { message: 'credential verification could not be completed' }
          : !signatureOk
            ? {
                message: signatureError,
                // credentials-service reports replay 'NOK' only when the SD-JWT
                // key-binding (KB-JWT nonce/audience/signature) check failed.
                code: c.replay === 'NOK' ? 'HOLDER_BINDING_FAILED' : reported ?? 'SIGNATURE_INVALID',
              }
            : revoked
              ? { message: suspended ? 'embedded VC revoked or suspended' : 'embedded VC revoked', code: 'REVOKED' }
              : statusRejected
                ? { message: 'embedded VC status could not be verified', code: 'STATUS_UNVERIFIED' }
                : null;
    const types = ([] as string[]).concat(vc.types || []);
    reports.push({
      queryId,
      format: vc.format,
      issuer: vc.issuer ?? null,
      type: vc.vct ?? types[types.length - 1] ?? null,
      // The window credentials-service judged `checks.validity` against, so the two agree.
      validFrom: verifyRes?.validity?.notBefore ?? null,
      validUntil: verifyRes?.validity?.notAfter ?? null,
      checks: {
        signature: signatureOk ? 'OK' : 'FAILED',
        validity: expired || notYetValid ? 'FAILED' : 'OK',
        status: revoked ? 'FAILED' : statusOk ? 'OK' : 'NOT_CHECKED',
      },
      ...(failure ? { error: failure.message, ...(failure.code ? { errorCode: failure.code } : {}) } : {}),
    });
    if (failure) throw failure.code ? new VpError(failure.code, failure.message) : new Error(failure.message);
  }

  // A result stays readable until its TTL. With `consume`, a final result (verified
  // or failed) is single-read instead: getdel is atomic, so concurrent polls can't
  // both consume it, and the state index goes with it. A second read is a 404.
  // A pending result is never consumed.
  async getStatus(id: string, consume = false) {
    const key = `oid4vp:txn:${id}`;
    const txn = await this.store.get<VpTxn>(key);
    if (!txn) throw new NotFoundException('VP transaction not found');
    if (txn.status === 'pending') return { status: txn.status };
    const final = consume ? await this.store.getdel<VpTxn>(key) : txn;
    if (!final) throw new NotFoundException('VP transaction not found');
    if (consume) await this.store.del(`oid4vp:state:${final.state}`);
    return { status: final.status, ...(final.result || {}) };
  }

  /**
   * The signature algorithms on an SD-JWT+KB presentation: the issuer's JWS and
   * the Key Binding JWT.
   *
   * Header inspection only — both signatures are verified elsewhere. This exists
   * so a relying party can apply an algorithm allowlist, which it otherwise
   * cannot do: `alg` lives in the JWS header and never reaches the claim set.
   */
  private presentationAlgs(sdJwt: string): string[] {
    const parts = String(sdJwt).split('~');
    const jws = parts[0];
    // No trailing '~' means the last segment is the KB-JWT.
    const kbJwt = String(sdJwt).endsWith('~') ? undefined : parts[parts.length - 1];
    const algs: string[] = [];
    for (const token of [jws, kbJwt]) {
      if (!token) continue;
      try {
        const alg = jose.decodeProtectedHeader(token)?.alg;
        if (typeof alg === 'string') algs.push(alg);
      } catch {
        // Unparseable header: the signature checks above already gate trust, and
        // an absent alg must not be reported as an acceptable one.
      }
    }
    return [...new Set(algs)];
  }

  /**
   * The signature algorithm(s) behind a Data Integrity proof, as JOSE `alg`
   * names so one allowlist covers SD-JWT and ldp_vc alike.
   *
   * JsonWebSignature2020 carries a JWS, whose header names the alg. The other
   * suites fix their algorithm by name. An unrecognised suite is reported as
   * its own type rather than omitted: omitting it would leave only the other
   * signature's alg on the result, and an allowlist would approve a
   * presentation whose credential signature it never saw.
   */
  private ldpProofAlgs(proof: any): string[] {
    const proofs = Array.isArray(proof) ? proof : proof ? [proof] : [];
    const SUITE_ALG: Record<string, string> = {
      Ed25519Signature2018: 'EdDSA',
      Ed25519Signature2020: 'EdDSA',
      RsaSignature2018: 'RS256',
      EcdsaSecp256k1Signature2019: 'ES256K',
    };
    // DataIntegrityProof names its algorithm in `cryptosuite`. ecdsa-rdfc-2019 covers P-256 and P-384; the curve
    // shows in the signature length (r||s: 64 or 96 bytes).
    const ecdsaAlg = (proofValue: unknown): string => {
      try {
        const length = typeof proofValue === 'string' && proofValue.startsWith('z') ? bs58.decode(proofValue.slice(1)).length : 0;
        return ({ 64: 'ES256', 96: 'ES384' } as Record<number, string>)[length] ?? 'ecdsa-rdfc-2019';
      } catch {
        return 'ecdsa-rdfc-2019';
      }
    };
    const CRYPTOSUITE_ALG: Record<string, (p: any) => string> = {
      'eddsa-rdfc-2022': () => 'EdDSA',
      'ecdsa-rdfc-2019': (p) => ecdsaAlg(p.proofValue),
    };
    return proofs.map((p: any) => {
      if (p?.type === 'JsonWebSignature2020' && typeof p.jws === 'string') {
        try {
          const alg = jose.decodeProtectedHeader(p.jws)?.alg;
          if (typeof alg === 'string') return alg;
        } catch {
          // fall through: reported as the suite name, which no allowlist approves
        }
      }
      if (p?.type === 'DataIntegrityProof') return CRYPTOSUITE_ALG[p.cryptosuite]?.(p) ?? String(p.cryptosuite ?? 'DataIntegrityProof');
      return SUITE_ALG[p?.type] ?? String(p?.type ?? 'unknown');
    });
  }

  // Rebuilds an SD-JWT's claims from its signed payload and `~` segments, following
  // digests in every `_sd` array and `{"...": digest}` array element at any depth
  // (RFC 9901 Section 7.1). Undisclosed array elements are dropped. Trust is not
  // decided here: credentials.verify() rejects digest mismatches. `disclosedNames`
  // lists each disclosed claim's path as segments (e.g. `['address', 'city']`,
  // `['nationalities', 0]`), in the order the holder sent them. Not dot-joined:
  // a claim named `address.city` and `city` inside `address` must stay distinct.
  private revealSdJwtClaims(
    payload: Record<string, any>,
    segments: string[],
  ): { disclosed: Record<string, any>; disclosedNames: Array<Array<string | number>> } {
    const byDigest = new Map<string, any[]>();
    const wireOrder: string[] = [];
    for (const d of segments.filter((p) => p.length > 0)) {
      try {
        const decoded = JSON.parse(Buffer.from(d, 'base64url').toString('utf8'));
        if (!Array.isArray(decoded)) continue;
        const digest = crypto.createHash('sha256').update(d, 'ascii').digest().toString('base64url');
        byDigest.set(digest, decoded);
        wireOrder.push(digest);
      } catch {
        // The trailing Key Binding JWT, or a malformed disclosure: not a disclosure.
      }
    }

    const pathOf = new Map<string, Array<string | number>>();
    // Each digest is followed once. The token is not verified yet, so a crafted one
    // could reference the same disclosure many times and make the walk exponential.
    const take = (digest: string) => {
      if (pathOf.has(digest)) return undefined;
      return byDigest.get(digest);
    };
    const set = (obj: Record<string, any>, key: string, value: any) =>
      Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
    const walkArray = (node: any[], path: Array<string | number>): any[] => {
      const out: any[] = [];
      for (const item of node) {
        const digest =
          item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 1
            ? item['...']
            : undefined;
        if (typeof digest !== 'string') {
          out.push(walk(item, [...path, out.length]));
          continue;
        }
        const disclosure = take(digest);
        if (!disclosure || disclosure.length !== 2) continue;
        pathOf.set(digest, [...path, out.length]);
        out.push(walk(disclosure[1], [...path, out.length]));
      }
      return out;
    };
    const walkObject = (node: Record<string, any>, path: Array<string | number>): Record<string, any> => {
      const out: Record<string, any> = {};
      for (const [key, value] of Object.entries(node)) {
        if (key !== '_sd') set(out, key, walk(value, [...path, key]));
      }
      for (const digest of Array.isArray(node._sd) ? node._sd : []) {
        const disclosure = take(digest);
        if (!disclosure || disclosure.length !== 3 || typeof disclosure[1] !== 'string') continue;
        const [, name, value] = disclosure;
        pathOf.set(digest, [...path, name]);
        set(out, name, walk(value, [...path, name]));
      }
      return out;
    };
    const walk = (node: any, path: Array<string | number>): any => {
      if (Array.isArray(node)) return walkArray(node, path);
      if (node && typeof node === 'object') return walkObject(node, path);
      return node;
    };

    const disclosed = walk(payload, []);
    delete disclosed._sd_alg;
    const disclosedNames = wireOrder.filter((d) => pathOf.has(d)).map((d) => pathOf.get(d) as Array<string | number>);
    return { disclosed, disclosedNames };
  }

  // Pulls embedded credentials out of a VP, normalising the claim shape across
  // ldp_vc (JSON-LD object) and jwt_vc_json / vc+sd-jwt (compact strings).
  private extractCredentials(vp: any): Array<ExtractedCredential & {
    // The claims the HOLDER chose to reveal, for SD-JWT only, as path segments
    // (`['learnerId']`, `['address', 'city']`).
    //
    // Kept separate from `claims` because `claims` is a merged view: the signed
    // payload's registered claims (iss, iat, sub, vct, cnf, ...) plus the
    // disclosed values. Comparing that against what a query asked for would
    // flag `iss` as an unrequested disclosure and refuse every presentation.
    // Only the `~` segments say what the holder actually disclosed.
    //
    // Undefined for formats that have no selective disclosure, where the
    // question does not arise: an ldp_vc or jwt_vc_json credential carries all
    // of its claims by construction and the holder chose nothing.
    disclosedNames?: Array<Array<string | number>>;
  }> {
    let list = vp.verifiableCredential || vp.verifiable_credential || [];
    if (!Array.isArray(list)) list = [list];
    return list.map((vc: any) => {
      if (typeof vc === 'string') {
        // enveloped: jwt_vc_json or vc+sd-jwt
        const isSdJwt = vc.includes('~');
        if (isSdJwt) {
          // SD-JWT's whole point is that disclosed claim values do NOT live
          // in the signed JWS payload — identity-service's signSdJwt()
          // strips each disclosable claim out to a `_sd` digest and carries
          // the real [salt, name, value] only in the `~`-joined disclosure
          // segments (see jwt.service.ts). Previously this only decoded the
          // JWS part, so `claims` here was just `{iss, sub, vct, _sd, ...}`
          // with every actual disclosed value missing — DCQL claim-path
          // matching against a real SD-JWT presentation always failed.
          // Digest verification against `_sd` already happens in
          // credentials.verify() below; this reconstructs the claim view
          // for holder-binding/DCQL purposes the same way identity-service's
          // own verifySdJwt() does.
          const parts = vc.split('~');
          let claims: any = {};
          try {
            claims = jose.decodeJwt(parts[0]);
          } catch {
            claims = {};
          }
          const vct = claims.vct;
          const issuer = issuerId(claims.iss);
          const { disclosed, disclosedNames } = this.revealSdJwtClaims(claims, parts.slice(1));
          return {
            raw: vc,
            types: ['VerifiableCredential'],
            vct,
            format: SD_JWT,
            claims: disclosed,
            subjectId: disclosed?.sub,
            issuer,
            disclosedNames,
          };
        }
        // jwt_vc_json: W3C VC-JWT convention, claims nested under `vc`.
        let claims: any = {};
        try {
          claims = jose.decodeJwt(vc);
        } catch {
          claims = {};
        }
        const inner = claims.vc || claims;
        const subject = inner.credentialSubject || claims;
        return {
          raw: vc,
          types: inner.type || ['VerifiableCredential'],
          format: 'jwt_vc_json',
          claims: subject,
          subjectId: subject?.id || claims.sub,
          issuer: issuerId(claims.iss ?? inner.issuer),
        };
      }
      // ldp_vc object
      const subject = vc.credentialSubject || {};
      return {
        raw: vc,
        types: vc.type || ['VerifiableCredential'],
        format: 'ldp_vc',
        claims: subject,
        subjectId: subject?.id,
        issuer: issuerId(vc.issuer),
      };
    });
  }
}
