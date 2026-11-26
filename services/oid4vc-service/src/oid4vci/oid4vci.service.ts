import {
  BadRequestException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { v4 as uuid } from 'uuid';
import * as crypto from 'crypto';
import { SESSION_STORE, SessionStore } from '../session/session-store.interface';
import { CredentialsClient } from '../clients/credentials.client';
import { SchemaClient, Oid4vciSchemaConfig } from '../clients/schema.client';
import { TokenService } from './token.service';
import { PopService } from './pop.service';
import { loadConfig } from '../config/configuration';
import { digestMultibase } from '../utils/multibase.util';
import { normalizeVct, slugifyVct, isAbsoluteHttpUri } from './vct.util';

const PREAUTH_GRANT = 'urn:ietf:params:oauth:grant-type:pre-authorized_code';

interface OfferSession {
  credentialConfigurationId: string;
  format: string;
  schemaId: string;
  schemaVersion: string;
  schemaName: string;
  // vc+sd-jwt only: the SAME normalized vct published in issuer metadata
  // (see vct.util.ts) — passed through to credentials-service at issuance so
  // the issued credential's vct matches what a wallet resolved from metadata.
  vct?: string;
  issuerDid: string;
  claims: Record<string, any>;
  /**
   * When the issued credential stops being valid (ISO date-time), e.g. the
   * birthday on which a derived "not over 18" becomes wrong. Absent: no expiry.
   */
  expirationDate?: string;
  preAuthCode: string;
  txCodeRequired: boolean;
  tags: string[];
  // Optional deferred: when set, issuance waits on this claim id.
  deferredClaimId?: string;
  // W3C VC Render Method (https://www.w3.org/TR/vc-render-method/) entry to
  // embed in the issued credential, pre-resolved at offer-creation time
  // (URL + digest) since only ldp_vc/jwt_vc_json carry a full W3C-shaped VC
  // object that has somewhere to put it.
  renderMethod?: Record<string, any>;
  // mso_mdoc (ISO/IEC 18013-5) docType/namespace config, carried from the
  // schema's oid4vciConfig.mdoc when format === 'mso_mdoc'.
  docType?: string;
  namespace?: string;
  elementMapping?: Record<string, { namespace: string; elementIdentifier: string }>;
  disclosable?: string[];
}

// Core OID4VCI orchestration. Owns short-lived session state (offers, codes,
// nonces, deferred txns) and delegates signing/verification to existing services.
@Injectable()
export class Oid4vciService {
  private readonly logger = new Logger(Oid4vciService.name);
  private readonly config = loadConfig();

  constructor(
    @Inject(SESSION_STORE) private readonly store: SessionStore,
    private readonly credentials: CredentialsClient,
    private readonly schema: SchemaClient,
    private readonly tokens: TokenService,
    private readonly pop: PopService,
  ) {}

  // --- Metadata ------------------------------------------------------------

  async issuerMetadata() {
    const configs = await this.schema.getOid4vciConfigs();
    const supported: Record<string, any> = {};
    for (const cfg of configs) {
      for (const format of cfg.formats) {
        // Schema *names* are user-chosen display labels, not guaranteed
        // unique (found live: three separate credential-schema records all
        // named "Age Verification Credential", onboarded at different
        // times, only some supporting vc+sd-jwt) — keying this map by
        // name+format let two different schemas compute the exact same id,
        // silently overwriting one schema's metadata entry with another's
        // whenever they shared a name+format pair. `schemaId` is assigned
        // per-record by credential-schema and is always unique, so it's the
        // only safe basis for the actual OID4VCI `credential_configuration_id`.
        const id = cfg.formats.length > 1 ? `${cfg.schemaId}_${format}` : cfg.schemaId;
        // mso_mdoc has no credentialSubject/type concept — OID4VCI's own
        // profile for it uses `doctype` and per-namespace `claims` display
        // instead of `credential_definition.type`, mirroring how `vct` is
        // the vc+sd-jwt-only field just above.
        const isMdoc = format === 'mso_mdoc';
        supported[id] = {
          format,
          scope: cfg.name,
          cryptographic_binding_methods_supported: ['did:web', 'did:key', 'jwk'],
          credential_signing_alg_values_supported: isMdoc ? ['ES256'] : ['ES256', 'Ed25519Signature2020'],
          proof_types_supported: {
            jwt: { proof_signing_alg_values_supported: isMdoc ? ['ES256'] : ['ES256', 'EdDSA'] },
          },
          // vct MUST be a URI if it contains a ':', and some wallets resolve
          // EVERY vct as a URL regardless of that spec carve-out, so a bare
          // display name like "National Identity Credential" crashes them on
          // the embedded space. normalizeVct() turns any non-URI schema name
          // into `<publicUrl>/vct/<slug>`, which vct.controller.ts then
          // actually serves as SD-JWT VC Type Metadata.
          ...(format === 'vc+sd-jwt' ? { vct: normalizeVct(cfg.vct, this.config.publicUrl) } : {}),
          display: cfg.display,
          // `credential_definition` is the W3C-format parameter (ldp_vc /
          // jwt_vc_json). SD-JWT VC identifies its type with `vct` (set above)
          // and mdoc with `doctype`, and neither may carry it: a strict wallet
          // parses each configuration against its format's schema and discards
          // the whole entry when an unexpected member is present — confirmed
          // live, a real wallet dropped every vc+sd-jwt configuration, leaving
          // `offeredCredentialConfigurations` empty and the offer unusable
          // ("'credentialConfigurationIds' may not be empty").
          ...(isMdoc
            ? {
                doctype: cfg.mdoc?.docType,
                claims: { [cfg.mdoc?.namespace]: {} },
              }
            : format === 'vc+sd-jwt'
              ? {}
              : {
                  credential_definition: {
                    type: ['VerifiableCredential', cfg.name],
                    // The contexts issued credentials carry (see issueForSession),
                    // at the public URL. Inji-SDK wallets build their request
                    // from this and refuse to download without it.
                    '@context': [
                      'https://www.w3.org/2018/credentials/v1',
                      `${this.config.publicUrl}/contexts/${encodeURIComponent(cfg.name)}`,
                    ],
                  },
                }),
          // internal hint (not part of the spec response consumers care about)
          _schema: { id: cfg.schemaId, version: cfg.version, tags: cfg.tags },
        };
      }
    }

    const base = {
      credential_issuer: this.config.publicUrl,
      authorization_servers: [this.config.publicUrl],
      credential_endpoint: `${this.config.publicUrl}/oid4vc/credential`,
      nonce_endpoint: `${this.config.publicUrl}/oid4vc/nonce`,
      deferred_credential_endpoint: `${this.config.publicUrl}/oid4vc/deferred`,
      notification_endpoint: `${this.config.publicUrl}/oid4vc/notification`,
    };

    // Draft-13 (Inji) uses `credentials_supported`; final 1.0 uses
    // `credential_configurations_supported`.
    if (this.config.draft13CompatMode) {
      return { ...base, credentials_supported: supported };
    }
    return { ...base, credential_configurations_supported: supported };
  }

  // SD-JWT VC Type Metadata (draft-ietf-oauth-sd-jwt-vc §11) for a vct we
  // normalized into `<publicUrl>/vct/<slug>` (see vct.util.ts / issuerMetadata
  // above). Per the spec, when vct is a plain HTTPS URI (no .well-known
  // indirection), the URI itself is fetched directly for this document — so
  // this handler serves the same slug the metadata already advertises.
  // Multiple schemas can legitimately share one vct slug (same credential
  // type, different issuers/versions) — the first vc+sd-jwt match is
  // authoritative for display purposes, matching issuerMetadata()'s own
  // per-name (not per-schemaId) `vct` derivation.
  async getVctTypeMetadata(slug: string) {
    const configs = await this.schema.getOid4vciConfigs();
    const cfg = configs.find(
      (c) =>
        c.formats.includes('vc+sd-jwt') &&
        !isAbsoluteHttpUri(c.vct) &&
        slugifyVct(c.vct) === slug,
    );
    if (!cfg) {
      throw new NotFoundException(`No vc+sd-jwt credential type found for vct slug '${slug}'`);
    }
    return {
      vct: normalizeVct(cfg.vct, this.config.publicUrl),
      name: cfg.name,
      display: cfg.display,
    };
  }

  // --- Offer ---------------------------------------------------------------

  async createOffer(body: {
    credential_configuration_id: string;
    claims: Record<string, any>;
    format?: string;
    tx_code_required?: boolean;
    tags?: string[];
    deferred_claim_id?: string;
    /** Optional ISO date / date-time after which the credential is invalid; must be in the future. */
    expiration_date?: string;
  }) {
    const configs = await this.schema.getOid4vciConfigs();
    // Prefer an exact match on the stable, always-unique schemaId — this is
    // what issuerMetadata() now actually publishes as credential_configuration_id
    // (see comment there), and the only lookup that's unambiguous regardless
    // of how many schemas happen to share a display name. Schema names are
    // kept as a convenience-only fallback for callers still passing the
    // human-readable label (e.g. hand-typed test curls).
    const rawId = body.credential_configuration_id;
    // Resolve in the order a spec-compliant wallet would: the exact config id
    // published in issuer metadata. That id is the bare schemaId for
    // single-format schemas, or `schemaId_<format>` for multi-format ones —
    // and the wallet references it directly, WITHOUT sending a separate
    // `format`. So derive the format from the suffix when it isn't supplied,
    // rather than 404ing (found live: posting the metadata key
    // `did:schema:..._jwt_vc_json` with no `format` failed the old
    // schemaId/schemaId_${format} match and was rejected).
    let derivedFormat: string | undefined = body.format;
    let cfg = configs.find((c) => c.schemaId === rawId);
    if (cfg) {
      derivedFormat = derivedFormat || cfg.formats[0];
    } else {
      for (const c of configs) {
        const suffix = c.formats.find((f) => `${c.schemaId}_${f}` === rawId);
        if (suffix) {
          cfg = c;
          derivedFormat = derivedFormat || suffix;
          break;
        }
      }
    }
    if (!cfg) {
      const candidates = configs.filter(
        (c) =>
          c.name === rawId ||
          c.formats.some((f) => `${c.name}_${f}` === rawId),
      );
      // Multiple schemas can share the same display name (found live: three
      // separate "Age Verification Credential" schemas onboarded at
      // different times, only the newer ones supporting vc+sd-jwt) —
      // picking the first name match unconditionally made the SD-JWT-capable
      // schemas permanently unreachable by name. Prefer whichever candidate
      // actually supports the requested format; fall back to the first
      // match when no format was specified or none support it (surfaces the
      // error below). Still ambiguous in principle if two same-named
      // schemas both support the requested format — pass schemaId to avoid
      // that entirely.
      cfg =
        (body.format && candidates.find((c) => c.formats.includes(body.format))) ||
        candidates[0];
      // Same suffix-derivation as above, for the name-based fallback.
      if (cfg && !derivedFormat) {
        const matched = cfg;
        derivedFormat = matched.formats.find((f) => `${matched.name}_${f}` === rawId) || matched.formats[0];
      }
    }
    if (!cfg) {
      throw new NotFoundException(
        `Credential configuration '${rawId}' not enabled for OID4VCI`,
      );
    }
    const format = derivedFormat || cfg.formats[0] || 'ldp_vc';
    if (!cfg.formats.includes(format)) {
      throw new BadRequestException(`Format '${format}' not supported for this credential`);
    }
    if (format === 'mso_mdoc' && !cfg.mdoc) {
      throw new BadRequestException(
        `Schema '${cfg.schemaId}' is missing oid4vciConfig.mdoc (docType/namespace) required for mso_mdoc`,
      );
    }
    // No real out-of-band PIN storage/comparison exists yet — token() only
    // ever checked that SOME tx_code was submitted, not that it matched
    // anything the issuer actually distributed. An issuer enabling this
    // reasonably believes they've added a second factor; in practice anyone
    // holding the pre-authorized code could redeem it with any 6 digits. A
    // silently no-op security control is worse than an unimplemented one, so
    // refuse to create the offer rather than accept a flag that does nothing.
    if (body.tx_code_required) {
      throw new BadRequestException(
        'tx_code_required is not yet implemented (no PIN storage/verification exists) — omit it',
      );
    }
    // Must match the key issuerMetadata() publishes under
    // credential_configurations_supported so wallets can correlate the offer.
    const configId = cfg.formats.length > 1 ? `${cfg.schemaId}_${format}` : cfg.schemaId;

    const id = uuid();
    const expirationDate = this.parseExpirationDate(body.expiration_date);
    const preAuthCode = this.randomToken();
    const session: OfferSession = {
      credentialConfigurationId: configId,
      format,
      schemaId: cfg.schemaId,
      schemaVersion: cfg.version,
      schemaName: cfg.name,
      vct: format === 'vc+sd-jwt' ? normalizeVct(cfg.vct, this.config.publicUrl) : undefined,
      // Sign as the schema's own author DID when it has one — falls back to
      // the single server-wide ISSUER_DID for schemas authored before this
      // field existed, or left blank. Every schema already requires an
      // `author` DID at creation time; this is the first place it's
      // actually used, rather than every issued credential (regardless of
      // schema) always carrying the same one hardcoded issuer.
      issuerDid: cfg.author || this.tokens.getIssuerDid(),
      claims: body.claims || {},
      ...(expirationDate ? { expirationDate } : {}),
      preAuthCode,
      txCodeRequired: !!body.tx_code_required,
      tags: body.tags || cfg.tags || [cfg.name],
      deferredClaimId: body.deferred_claim_id,
      renderMethod: this.resolveRenderMethod(cfg, format),
      docType: cfg.mdoc?.docType,
      namespace: cfg.mdoc?.namespace,
      elementMapping: cfg.mdoc?.elementMapping,
      disclosable: cfg.disclosable,
    };
    await this.store.set(`oid4vc:offer:${id}`, session, this.config.ttl.offer);
    // Index by pre-auth code for the token endpoint.
    await this.store.set(`oid4vc:code:${preAuthCode}`, { offerId: id }, this.config.ttl.offer);

    const offerObject = this.buildOfferObject(configId, preAuthCode, session.txCodeRequired);
    const offerUri = `${this.config.publicUrl}/oid4vc/offer/${id}`;
    const qrData = `openid-credential-offer://?credential_offer_uri=${encodeURIComponent(offerUri)}`;

    return {
      offer_id: id,
      credential_offer_uri: offerUri,
      credential_offer: offerObject,
      qr_data: qrData,
    };
  }

  async getOffer(id: string) {
    const session = await this.store.get<OfferSession>(`oid4vc:offer:${id}`);
    if (!session) throw new NotFoundException('Offer not found or expired');
    return this.buildOfferObject(
      session.credentialConfigurationId,
      session.preAuthCode,
      session.txCodeRequired,
    );
  }

  private buildOfferObject(configId: string, preAuthCode: string, txCodeRequired: boolean) {
    const grant: any = { 'pre-authorized_code': preAuthCode };
    if (this.config.draft13CompatMode) {
      // draft-13 idiom
      grant.user_pin_required = txCodeRequired;
    } else if (txCodeRequired) {
      grant.tx_code = { input_mode: 'numeric', length: 6 };
    }
    return {
      credential_issuer: this.config.publicUrl,
      // draft-13 offers list `credentials`; final-1.0 offers list
      // `credential_configuration_ids` — matches issuerMetadata()'s split.
      ...(this.config.draft13CompatMode
        ? { credentials: [configId] }
        : { credential_configuration_ids: [configId] }),
      grants: { [PREAUTH_GRANT]: grant },
    };
  }

  // --- Token ---------------------------------------------------------------

  async token(body: Record<string, any>) {
    const grantType = body.grant_type;
    if (grantType !== PREAUTH_GRANT) {
      throw new BadRequestException('unsupported_grant_type');
    }
    const code = body['pre-authorized_code'];
    if (!code) throw new BadRequestException('invalid_request: missing pre-authorized_code');

    // Atomic single-use consume of the code index.
    const codeEntry = await this.store.getdel<{ offerId: string }>(`oid4vc:code:${code}`);
    if (!codeEntry) throw new BadRequestException('invalid_grant: bad or used code');
    const session = await this.store.get<OfferSession>(`oid4vc:offer:${codeEntry.offerId}`);
    if (!session) throw new BadRequestException('invalid_grant: offer expired');

    // tx_code / user_pin check. createOffer() now refuses to create a
    // tx_code_required offer at all (no real PIN storage/verification
    // exists), so this only fires for an offer created before that fix and
    // still within its TTL — fail closed rather than accept any non-empty
    // value, since there's nothing genuine to compare it against.
    if (session.txCodeRequired) {
      throw new BadRequestException(
        'invalid_request: tx_code_required offers are no longer supported (no PIN verification exists)',
      );
    }

    const accessToken = await this.tokens.mintAccessToken({
      sub: codeEntry.offerId,
      credential_configuration_id: session.credentialConfigurationId,
    });
    const cNonce = await this.issueNonce();

    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.config.ttl.accessToken,
      c_nonce: cNonce,
      c_nonce_expires_in: this.config.ttl.nonce,
      // draft-13 wallets also read authorization_details / c_nonce here.
    };
  }

  // --- Nonce ---------------------------------------------------------------

  /** Validates an offer's optional expiration_date: a real date, in the future. */
  private parseExpirationDate(value: unknown): string | undefined {
    if (value === undefined || value === null || value === '') return undefined;
    const date = new Date(String(value));
    if (typeof value !== 'string' || Number.isNaN(date.getTime())) {
      throw new BadRequestException('invalid_request: expiration_date is not a valid date');
    }
    if (date.getTime() <= Date.now()) {
      throw new BadRequestException('invalid_request: expiration_date must be in the future');
    }
    return date.toISOString();
  }

  async issueNonce(): Promise<string> {
    const nonce = this.randomToken();
    await this.store.set(`oid4vc:nonce:${nonce}`, '1', this.config.ttl.nonce);
    return nonce;
  }

  // --- Credential ----------------------------------------------------------

  async credential(authHeader: string | undefined, body: Record<string, any>) {
    const tokenPayload = await this.tokens.validateAccessToken(authHeader);
    const offerId = tokenPayload.sub;
    const session = await this.store.get<OfferSession>(`oid4vc:offer:${offerId}`);
    if (!session) throw new BadRequestException('Offer session expired');

    // Verify holder proof-of-possession.
    // Draft wallets send `proof.jwt`; OID4VCI 1.0 sends `proofs.jwt[]` (only the first proof is used).
    const proofJwt = body?.proof?.jwt ?? body?.proofs?.jwt?.[0];
    if (!proofJwt) throw new BadRequestException('Missing proof.jwt');
    // Nonce inside the proof must be a live, single-use c_nonce.
    const proofClaims = this.decodeJwtClaims(proofJwt);
    const nonce = proofClaims?.nonce;
    const nonceValid = await this.store.getdel(`oid4vc:nonce:${nonce}`);
    if (!nonceValid) {
      throw new BadRequestException({ error: 'invalid_or_missing_proof', c_nonce: await this.issueNonce() });
    }
    const popResult = await this.pop.verifyJwtProof(proofJwt, {
      audience: this.config.publicUrl,
      nonce,
    });
    if (!popResult.valid) {
      throw new BadRequestException(`invalid_proof: ${popResult.error}`);
    }

    // Deferred: if the offer is tied to an unresolved claim, return a txn id.
    if (session.deferredClaimId && !(await this.isClaimReady(session.deferredClaimId))) {
      const txId = uuid();
      await this.store.set(
        `oid4vc:deferred:${txId}`,
        {
          offerId,
          holderDid: popResult.holderDid,
          holderJwk: popResult.holderJwk,
          holderKid: popResult.holderKid,
        },
        this.config.ttl.deferred,
      );
      return { transaction_id: txId, c_nonce: await this.issueNonce() };
    }

    const credential = await this.issueForSession(
      session,
      popResult.holderDid,
      popResult.holderJwk,
      popResult.holderKid,
    );
    // `credentials[]` is the OID4VCI 1.0 shape; `credential` is kept for draft wallets.
    return { credential, credentials: [{ credential }], c_nonce: await this.issueNonce(), format: session.format };
  }

  async deferred(authHeader: string | undefined, body: Record<string, any>) {
    await this.tokens.validateAccessToken(authHeader);
    const txId = body?.transaction_id;
    if (!txId) throw new BadRequestException('Missing transaction_id');
    const txn = await this.store.get<any>(`oid4vc:deferred:${txId}`);
    if (!txn) throw new NotFoundException('Unknown transaction_id');
    const session = await this.store.get<OfferSession>(`oid4vc:offer:${txn.offerId}`);
    if (!session) throw new BadRequestException('Offer session expired');

    if (session.deferredClaimId && !(await this.isClaimReady(session.deferredClaimId))) {
      // Still pending — spec: 202 with interval hint (handled in controller).
      return { pending: true, interval: 60 };
    }
    const credential = await this.issueForSession(session, txn.holderDid, txn.holderJwk, txn.holderKid);
    await this.store.del(`oid4vc:deferred:${txId}`);
    return { credential, credentials: [{ credential }], format: session.format };
  }

  async notification(authHeader: string | undefined, body: Record<string, any>) {
    await this.tokens.validateAccessToken(authHeader);
    // MVP: log accept/deny telemetry only.
    this.logger.log(`OID4VCI notification: ${JSON.stringify(body)}`);
    return;
  }

  // --- Internal ------------------------------------------------------------

  private async issueForSession(
    session: OfferSession,
    holderDid?: string,
    holderJwk?: any,
    holderKid?: string,
  ) {
    // credentialConfigurationId is now schemaId-based (see createOffer /
    // issuerMetadata) rather than name-based, so the readable VC type name
    // can no longer be derived by splitting it — it's carried separately.
    const typeName = session.schemaName;
    const credential = {
      // The base VC context alone only defines id/type/issuer/credentialSubject
      // etc. — it has no term for schema-specific claims like `name` or
      // `birthdate`, and no term for a type name containing spaces (e.g.
      // "OID4VC Pilot Credential"). For ldp_vc, identity-service's Ed25519
      // linked-data-proof signer canonicalizes in JSON-LD "safe mode" (found
      // live: undefined property terms get silently dropped and throw
      // `jsonld.ValidationError: Safe mode validation error`; a type name
      // with a space expands to a malformed IRI and throws "relative @type
      // reference" — neither ever surfaced before since every prior test in
      // this session used jwt_vc_json, which never runs JSON-LD expansion at
      // all). A `@vocab` fallback plus an explicit type-name term fixes both
      // — but found live AGAIN: inlining that as a JSON object in @context
      // crashes wallets whose parser assumes every @context entry is a plain
      // URL string. So the mapping is served as a real document (AppController's
      // `/contexts/:typeName`) and referenced by URL here.
      //
      // internalUrl, not publicUrl: this URL is dereferenced by
      // identity-service's own JSON-LD signer, from inside identity-service's
      // container — not by the wallet. The shipped compose stack's PUBLIC_URL
      // default (http://localhost:3400) resolves to identity-service's own
      // loopback there, not back to this service, which previously made every
      // ldp_vc issuance fail with an ECONNREFUSED-driven signing error.
      '@context': [
        'https://www.w3.org/2018/credentials/v1',
        `${this.config.internalUrl}/contexts/${encodeURIComponent(typeName)}`,
      ],
      type: ['VerifiableCredential', typeName],
      issuer: session.issuerDid,
      issuanceDate: new Date().toISOString(),
      ...(session.expirationDate ? { expirationDate: session.expirationDate } : {}),
      credentialSubject: {
        ...(holderDid ? { id: holderDid } : {}),
        ...session.claims,
      },
      // W3C VC Render Method (https://www.w3.org/TR/vc-render-method/) —
      // resolved once at offer-creation time (resolveRenderMethod()); the
      // per-type @vocab context above already covers its terms too, since
      // it maps any undefined property to a generic IRI rather than just
      // the schema's own claim names.
      ...(session.renderMethod ? { renderMethod: [session.renderMethod] } : {}),
    };
    const res = await this.credentials.issue({
      credential,
      credentialSchemaId: session.schemaId,
      credentialSchemaVersion: session.schemaVersion,
      tags: session.tags,
      format: session.format,
      holderJwk,
      holderKid,
      ...(session.format === 'vc+sd-jwt' ? { vct: session.vct } : {}),
      // mso_mdoc-only: the generic W3C `credential` object above is still
      // built (and still schema-validated against its flat
      // credentialSubject) for consistency with every other format, but the
      // actual signed wire content for mdoc comes from these fields instead
      // — see credential-format.service.ts signMdoc().
      ...(session.format === 'mso_mdoc'
        ? { docType: session.docType, namespaces: this.buildMdocNamespaces(session) }
        : {}),
      ...(session.disclosable?.length ? { disclosable: session.disclosable } : {}),
    });

    if (Array.isArray(res.credential?.['@context'])) {
      res.credential['@context'] = res.credential['@context'].map((entry: string) =>
        typeof entry === 'string' && entry.startsWith(this.config.internalUrl)
          ? entry.replace(this.config.internalUrl, this.config.publicUrl)
          : entry,
      );
    }
    return res.credential;
  }

  // Maps flat OID4VCI claims into mdoc's {namespace: {elementIdentifier:
  // value}} shape, using elementMapping to override the default namespace
  // for specific claim names when they don't already match an ISO-registered
  // element identifier in that namespace.
  private buildMdocNamespaces(session: OfferSession): Record<string, Record<string, any>> {
    const namespaces: Record<string, Record<string, any>> = {};
    for (const [claim, value] of Object.entries(session.claims)) {
      const mapping = session.elementMapping?.[claim];
      const ns = mapping?.namespace || session.namespace;
      const elementId = mapping?.elementIdentifier || claim;
      namespaces[ns] = { ...(namespaces[ns] || {}), [elementId]: value };
    }
    return namespaces;
  }

  // Hook point for deferred issuance backed by the attestation/claim workflow.
  // Default (no claim workflow wired): treat as ready.
  private async isClaimReady(_claimId: string): Promise<boolean> {
    return true;
  }

  // W3C VC Render Method (https://www.w3.org/TR/vc-render-method/): only
  // applies to formats that carry a full W3C-shaped VC object to attach it
  // to (ldp_vc, jwt_vc_json) — vc+sd-jwt has its own, separate IETF
  // mechanism (SD-JWT VC Type Metadata) and mso_mdoc has no analog. Resolved
  // once at offer-creation time (not per-issuance) since the URL/digest are
  // fixed for a given schema.
  private resolveRenderMethod(
    cfg: Oid4vciSchemaConfig,
    format: string,
  ): Record<string, any> | undefined {
    const rm = cfg.renderMethod;
    if (!rm || (format !== 'ldp_vc' && format !== 'jwt_vc_json')) return undefined;
    const base = {
      type: rm.type || 'SvgRenderingTemplate',
      ...(rm.name ? { name: rm.name } : {}),
      ...(rm.cssMediaQuery ? { css3MediaQuery: rm.cssMediaQuery } : {}),
    };
    if (rm.svg) {
      return {
        id: `${this.config.publicUrl}/render-templates/${encodeURIComponent(cfg.schemaId)}`,
        ...base,
        digestMultibase: digestMultibase(rm.svg),
      };
    }
    if (rm.url) {
      return { id: rm.url, ...base };
    }
    return undefined;
  }

  private randomToken(): string {
    return crypto.randomBytes(24).toString('base64url');
  }

  private decodeJwtClaims(jwt: string): any {
    try {
      const [, payload] = jwt.split('.');
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      return {};
    }
  }
}
