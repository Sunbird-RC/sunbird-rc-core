import { HttpService } from '@nestjs/axios';
import { Injectable, Logger } from '@nestjs/common';
import { firstValueFrom } from 'rxjs';
import { loadConfig, type RelatedEntitySpec } from '../config/configuration';
import { AmbiguousSubjectError, SubjectNotAttestedError } from '../claims/claim-source.interface';
import type { ClaimSource } from '../oid4vci/registry-claims.util';

/**
 * Attestation state of an approved entry. The registry moves an entry from
 * PUBLISHED to INVALID when the record is edited through its PUT update
 * endpoints, but does so in the background after the edit is saved. Edits
 * through POST /api/v1/{entity}/{id}/{property} do not cancel approvals.
 */
const ATTESTED = 'PUBLISHED';

/**
 * How many related records one search returns. Unapproved records are filtered
 * out after the search, so a small limit could return only unapproved ones while
 * an approved one is left out. One request, not pages: the registry's search has
 * no sort order, so separate pages can repeat or skip records. 2000 is the
 * registry's own default search limit (`search.limit`).
 */
const RELATED_SEARCH_LIMIT = 2000;

/**
 * Reads entity records from the Sunbird RC registry.
 *
 * This exists so wallet self-service issuance can source a credential's claims
 * from the system of record rather than from the request. In that flow the
 * caller is the holder's own wallet, so anything it sends about itself is
 * unverified by definition — the only trustworthy input is the subject id inside
 * its Keycloak access token, which this client turns into a record.
 *
 * Which entities those are is CONFIGURATION (`registrySources`), not code: this
 * client works for any registry, and issuing a new credential type over new
 * entities needs no change here.
 */
@Injectable()
export class RegistryClient {
  private readonly logger = new Logger(RegistryClient.name);
  private readonly config = loadConfig();

  constructor(private readonly http: HttpService) {
    if (!this.enabled) return;
    // Refused at startup rather than warned about: this setting decides what may
    // be issued, and a part of it that silently does not apply issues
    // credentials it was meant to stop.
    const { subjectEntity, related, requiredAttestations } = this.config.registrySources;
    const { byEntity, malformed } = requiredAttestations;
    if (malformed.length) {
      throw new Error(
        `REGISTRY_REQUIRED_ATTESTATIONS entries must be Entity.policy; ` +
          `not: ${malformed.join(', ')}`,
      );
    }
    // Entity names are case-sensitive, and a requirement on an entity this
    // service never reads would never be checked.
    const read = new Set([subjectEntity, ...related.map((r) => r.entity)]);
    const unread = [...byEntity.keys()].filter((entity) => !read.has(entity));
    if (unread.length) {
      throw new Error(
        `REGISTRY_REQUIRED_ATTESTATIONS names ${unread.join(', ')}, which is neither ` +
          `REGISTRY_SUBJECT_ENTITY nor in REGISTRY_RELATED_ENTITIES (names are case-sensitive)`,
      );
    }
  }

  get enabled(): boolean {
    return Boolean(this.config.registryBaseUrl);
  }

  private get baseUrl(): string {
    return this.config.registryBaseUrl.replace(/\/$/, '');
  }

  /**
   * Searches one entity type, sending no token. The registry's search endpoint
   * does not read one: it is open to everyone unless the schema sets
   * `enableSearch: false` (the default is true), and then refused for everyone.
   * The holder's token is deliberately not forwarded either. Authorisation is
   * enforced by the caller instead — a holder only ever reaches the record named
   * by their own token's subject claim.
   */
  async search<T = Record<string, any>>(
    entity: string,
    filters: Record<string, unknown>,
    limit = 100,
  ): Promise<T[]> {
    if (!this.enabled) return [];
    try {
      const res = await firstValueFrom(
        this.http.post(
          `${this.baseUrl}/api/v1/${encodeURIComponent(entity)}/search`,
          { offset: 0, limit, filters },
          { headers: { 'content-type': 'application/json' } },
        ),
      );
      const data = res.data;
      // The registry returns a bare array on some versions and {data:[…]} on
      // others; normalise rather than depending on which is deployed.
      return Array.isArray(data) ? data : (data?.data ?? []);
    } catch (err: any) {
      this.logger.error(
        `Registry search ${entity} failed: ${err?.response?.status ?? ''} ${err?.message ?? err}`,
      );
      throw new Error(`registry unavailable: ${err?.message ?? err}`);
    }
  }

  /** The single record for a subject id, or undefined. */
  async findOne<T = Record<string, any>>(
    entity: string,
    field: string,
    value: string,
  ): Promise<T | undefined> {
    const rows = await this.search<T>(entity, { [field]: { eq: value } }, 1);
    return rows[0];
  }

  /**
   * Everything issuance needs about one subject, as claim sources in precedence
   * order: the subject record first, then one record from each configured related
   * entity.
   *
   * The entities come from configuration, so this method names none of them. All
   * of them are fetched regardless of which credential is being issued, because
   * the claim resolver — not this client — decides which records a given type
   * draws on. Fetching per credential type would split that decision across two
   * places, and the searches are indexed and run concurrently.
   *
   * ONE record per related entity, not the list: the holder does not get to choose
   * which of their records a self-issued credential describes (a wallet has no UI
   * for it, and letting the request choose would be a way to ask for someone
   * else's row). The configured sort makes that choice deterministic — newest
   * first unless the deployment says otherwise.
   */
  async subjectSources(subjectId: string): Promise<{
    subject?: Record<string, any>;
    sources: ClaimSource[];
  }> {
    const { subjectEntity, subjectKey, subjectScopeField, subjectScopeValue, related } =
      this.config.registrySources;
    if (!subjectEntity || !subjectKey) {
      throw new Error(
        'registry claim sources are not configured: set REGISTRY_SUBJECT_ENTITY and ' +
          'REGISTRY_SUBJECT_KEY (or OIDC_SUBJECT_CLAIM / KEYCLOAK_SUBJECT_CLAIM) to the entity and field ' +
          'holding the subject record',
      );
    }

    const required = this.config.registrySources.requiredAttestations.byEntity;
    const [subject, ...relatedRecords] = await Promise.all([
      // Fetches two rows so a second match is detected: it means the key does not
      // identify a single record, and picking either would issue one holder's data
      // on another's behalf.
      this.search(
        subjectEntity,
        {
          [subjectKey]: { eq: subjectId },
          ...(subjectScopeField && subjectScopeValue
            ? { [subjectScopeField]: { eq: subjectScopeValue } }
            : {}),
        },
        2,
      ).then((rows) => {
        if (rows.length > 1) throw new AmbiguousSubjectError('registry', subjectId);
        return rows[0];
      }),
      ...related.map((spec) =>
        this.search(spec.entity, { [subjectKey]: { eq: subjectId } }, RELATED_SEARCH_LIMIT)
          .then((rows) => {
            if (rows.length >= RELATED_SEARCH_LIMIT) {
              this.logger.warn(
                `${spec.entity} has ${RELATED_SEARCH_LIMIT} or more records for this subject; ` +
                  `only ${RELATED_SEARCH_LIMIT} were considered.`,
              );
            }
            return rows;
          })
          // An entity a deployment has not created answers 4xx. That must not
          // fail issuance of credentials which never needed it: treated as "no
          // records", so the resolver reports any REQUIRED claim it fed as
          // missing, which names the real problem instead of a 500.
          .catch(() => [] as Record<string, any>[])
          // Records still awaiting approval are left out before choosing, so the
          // newest APPROVED one is used rather than a newer unapproved one.
          .then((rows) =>
            this.pickOne(
              rows.filter((r) => this.unattested(r, required.get(spec.entity)).length === 0),
              spec,
            ),
          ),
      ),
    ]);

    const notAttested = subject ? this.unattested(subject, required.get(subjectEntity)) : [];
    if (notAttested.length) {
      throw new SubjectNotAttestedError('registry', subjectId, notAttested);
    }

    return {
      subject,
      sources: [
        { entity: subjectEntity, record: subject },
        ...related.map((spec, i) => ({ entity: spec.entity, record: relatedRecords[i] })),
      ],
    };
  }

  /**
   * The required policies this record has no approved entry for. The registry
   * keeps each policy's attestations as an array field named after the policy;
   * a missing or empty field means none was ever approved.
   */
  private unattested(record: Record<string, any>, policies: string[] = []): string[] {
    return policies.filter(
      (policy) =>
        !(Array.isArray(record?.[policy]) && record[policy].some((a: any) => a?._osState === ATTESTED)),
    );
  }

  /** The one record a credential should describe, per the entity's sort order. */
  private pickOne(
    rows: Record<string, any>[],
    spec: RelatedEntitySpec,
  ): Record<string, any> | undefined {
    if (!spec.orderBy) {
      // Registry order is not a stable choice, so a holder with several records
      // could get a different one from one request to the next.
      if (rows.length > 1) {
        this.logger.warn(
          `${spec.entity} has ${rows.length} records for this subject and no orderBy is configured ` +
            `in REGISTRY_RELATED_ENTITIES: the credential may describe any of them. ` +
            `Set an order field, e.g. ${spec.entity}:year:desc.`,
        );
      }
      return rows[0];
    }
    const dir = spec.ascending ? 1 : -1;
    // Numeric where both sides are numeric (years, sequence numbers), string
    // otherwise (ISO dates sort correctly as strings, which covers most of the
    // rest without having to know the field's type).
    const sorted = [...rows].sort((a, b) => {
      const x = a?.[spec.orderBy!];
      const y = b?.[spec.orderBy!];
      const nx = Number(x);
      const ny = Number(y);
      if (Number.isFinite(nx) && Number.isFinite(ny)) return (nx - ny) * dir;
      return String(x ?? '').localeCompare(String(y ?? '')) * dir;
    });
    return sorted[0];
  }
}
