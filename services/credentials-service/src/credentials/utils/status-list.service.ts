import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaClient, VCStatus } from '@prisma/client';
import { IdentityUtilsService } from './identity.utils.service';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';
import { createHash, randomInt } from 'crypto';
import { statusListBaseUrl, statusListTokenUri } from './status-list-uri';
import { CredentialPayload, DIDDocument, IssuerType, Proof } from 'vc.types';
import { JwtCredentialSubject } from 'src/app.interface';
import { StatusResult } from '../dto/verify-response.dto';
import { repairSignedList } from './status-list-repair';

export interface StatusCheckOutcome {
  result: StatusResult;
  reason?: string;
}

const MAX_CAS_ATTEMPTS = 5;
const MAX_RANDOM_TRIES = 50;
const BITSTRING = 'BitstringStatusList';
// W3C Bitstring Status List minimum is 131,072 entries (16 KB) for group privacy.
const listLength = () => Number(process.env.STATUS_LIST_LENGTH) || 131072;
// A list is retired once this fraction of it has been handed out. Indexes are
// random, so the fuller the list the more picks collide; 0.5 keeps that cheap
// while the list still holds tens of thousands of credentials.
const fillLimit = () => Number(process.env.STATUS_LIST_FILL_LIMIT) || 0.5;
const baseUrl = () => statusListBaseUrl();
// Shortest list a verifier accepts (W3C: minimumNumberOfEntries, 131,072 by default).
const minListLength = () => Number(process.env.STATUS_LIST_MIN_LENGTH) || 131072;
// How long a verifier may cache a list, in seconds. Published as the W3C list's
// `ttl` (milliseconds), the IETF token's `ttl` (seconds) and Cache-Control max-age.
const listTtlSeconds = () => Number(process.env.STATUS_LIST_TTL) || 300;
const TOKEN_EXP_SECONDS = 24 * 60 * 60;
// A revocation still not on its list after this long raises an alert.
const alertAfterMs = () => Number(process.env.STATUS_SYNC_ALERT_AFTER_MS) || 15 * 60 * 1000;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

// Status list handling for issue / verify / revoke.
//  - allocateIndex(): reserve a random free bit for a newly issued VC
//  - buildCredentialStatus(): the `credentialStatus` entry embedded in the VC
//  - setRevoked / applyPendingRevocations(): flip bits + re-sign the list
//  - checkBit(): tri-state lookup used by verification
// New lists are W3C BitstringStatusList. Lists created before are
// RevocationList2020: still read and revoked, never allocated from again.
@Injectable()
export class StatusListService {
  private logger = new Logger(StatusListService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly rl: RevocationListImpl,
    private readonly identityUtilsService: IdentityUtilsService
  ) {}

  // The address a verifier uses for a list: a URL when STATUS_LIST_BASE_URL is
  // set (so any verifier can fetch it), otherwise the list's own id.
  publicRef(listId: string): string {
    const base = baseUrl();
    return base ? `${base}/${encodeURIComponent(listId)}` : listId;
  }

  // Inverse of publicRef: the local list id behind an entry's reference, or
  // null when it points at some other host (not fetched, see checkBit callers).
  localListId(ref: string): string | null {
    const base = baseUrl();
    if (base && ref.startsWith(base + '/')) return decodeURIComponent(ref.slice(base.length + 1));
    if (/^https?:\/\//i.test(ref)) return null;
    return ref;
  }

  // Reserve a random free index in the issuer's current list, creating the
  // list on first use and when the current one is a legacy list or full.
  //
  // One database transaction does both steps, so a failure can never leave the
  // counter advanced without a position claimed:
  //  1. take a slot with a conditional increment (enforces the fill limit)
  //  2. claim a random index by inserting (list, index); the primary key makes
  //     two callers picking the same index impossible, the loser picks again.
  // Random (not sequential) so an index reveals neither when a credential was
  // issued nor how many share the list.
  async allocateIndex(
    issuer: string
  ): Promise<{ statusListCredential: string; index: number }> {
    for (let round = 0; round < 10; round++) {
      const info = await this.prisma.revocationLists.findUnique({ where: { issuer } });
      if (!info || info.latestListFormat !== BITSTRING) {
        await this.rotateList(issuer, info?.latestRevocationListId);
        continue;
      }
      const listId = info.latestRevocationListId;
      const capacity = Math.max(1, Math.floor(info.latestListLength * fillLimit()));
      const index = await this.prisma.$transaction(
        async (tx) => {
          const slot = await tx.revocationLists.updateMany({
            where: { issuer, latestRevocationListId: listId, lastCredentialIdx: { lt: capacity } },
            data: { lastCredentialIdx: { increment: 1 } },
          });
          if (slot.count === 0) return null; // full, or another caller already moved to a new list
          for (let i = 0; i < MAX_RANDOM_TRIES; i++) {
            const idx = randomInt(info.latestListLength);
            const claimed = await tx.statusListAllocations.createMany({
              data: [{ listId, idx }],
              skipDuplicates: true,
            });
            if (claimed.count === 1) return idx;
          }
          // throwing rolls the counter increment back too
          throw new InternalServerErrorException('Could not reserve a status list index');
        },
        { maxWait: 30000, timeout: 30000 }
      );
      if (index === null) {
        await this.rotateList(issuer, listId);
        continue;
      }
      return { statusListCredential: listId, index };
    }
    throw new InternalServerErrorException('Could not allocate a status list');
  }

  // Creates a new list unless someone else already did (observedListId is the
  // list the caller saw as current). A lost race on first-ever creation is fine:
  // the caller re-reads and uses the winner's list.
  // Concurrent callers in this process share one creation instead of each
  // creating (and signing) a list only for all but one to be thrown away.
  private rotating = new Map<string, Promise<void>>();

  private rotateList(issuer: string, observedListId?: string): Promise<void> {
    const inflight = this.rotating.get(issuer);
    if (inflight) return inflight;
    const p = this.doRotateList(issuer, observedListId).finally(() => this.rotating.delete(issuer));
    this.rotating.set(issuer, p);
    return p;
  }

  private async doRotateList(issuer: string, observedListId?: string) {
    const current = await this.prisma.revocationLists.findUnique({ where: { issuer } });
    if (current && observedListId && current.latestRevocationListId !== observedListId) return;
    try {
      await this.createNewList(issuer);
    } catch (err) {
      const now = await this.prisma.revocationLists.findUnique({ where: { issuer } });
      if (!now || now.latestRevocationListId === observedListId) throw err;
    }
  }

  buildCredentialStatus(statusListCredential: string, index: number) {
    const ref = this.publicRef(statusListCredential);
    return {
      id: `${ref}#${index}`,
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: `${index}`,
      statusListCredential: ref,
    };
  }

  // Tri-state: a list we cannot read, verify or interpret is NOT_CHECKED, never
  // "not revoked". Reasons use the W3C Bitstring Status List error names.
  // `verifyList` (supplied by the verifier) returns a reason when the list
  // credential itself cannot be trusted: signature, validity dates, issuer.
  async checkBit(
    statusListCredential: string,
    index: number,
    purpose = 'revocation',
    verifyList?: (listSigned: any) => Promise<string | null>
  ): Promise<StatusCheckOutcome> {
    const notChecked = (reason: string): StatusCheckOutcome => ({ result: 'NOT_CHECKED', reason });
    let listVc: any;
    try {
      listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id: statusListCredential } });
    } catch (err) {
      this.logger.error('Error retrieving status list', err);
      return notChecked('STATUS_RETRIEVAL_ERROR');
    }
    if (!listVc) return notChecked('STATUS_RETRIEVAL_ERROR');

    if (verifyList) {
      try {
        const failure = await verifyList(listVc.signed);
        if (failure) return notChecked(failure);
      } catch (err) {
        this.logger.error('Error verifying status list', err);
        return notChecked('STATUS_VERIFICATION_ERROR');
      }
    }

    try {
      const encodedList = listVc.subject?.encodedList;
      if (!encodedList) return notChecked('MALFORMED_VALUE_ERROR');
      // an entry's purpose must be one this list was published for (lists from
      // before purposes existed are revocation lists)
      const purposes = [].concat(listVc.subject?.statusPurpose ?? 'revocation');
      if (!purposes.includes(purpose)) return notChecked('STATUS_VERIFICATION_ERROR');
      const decoded = await this.rl.decodeList({ encodedList });
      // the minimum protects holder privacy; lists from before it existed are exempt
      if (this.isBitstringList(listVc) && decoded.length < minListLength()) {
        return notChecked('STATUS_LIST_LENGTH_ERROR');
      }
      if (index < 0 || index >= decoded.length) return notChecked('RANGE_ERROR');
      return decoded.isRevoked(index)
        ? { result: 'FAILED', reason: 'REVOKED' }
        : { result: 'OK' };
    } catch (err) {
      this.logger.error('Error reading status list', err);
      return notChecked('MALFORMED_VALUE_ERROR');
    }
  }

  async setRevoked(statusListCredential: string, index: number, issuer: string) {
    return this.setRevokedBatch(statusListCredential, [index], issuer);
  }

  // Sets several bits with one re-sign. Revocation is permanent: this only ever
  // turns bits on, and no code path in this service turns a revocation bit off. The write is a compare-and-swap on the
  // encoded list: if another writer changed the list after we read it, our
  // update matches no row and we redo the read-modify-sign on fresh data
  // (previously the last writer silently overwrote the other's revocation).
  async setRevokedBatch(statusListCredential: string, indexes: number[], issuer: string) {
    try {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const listVc = await this.prisma.verifiableCredentials.findUnique({
          where: { id: statusListCredential },
        });
        if (!listVc) throw new InternalServerErrorException('Status list credential not found');
        const encodedList = (listVc.subject as any).encodedList;
        const decoded = await this.rl.decodeList({ encodedList });
        if (indexes.every((i) => decoded.isRevoked(i))) return; // already applied, no re-sign
        indexes.forEach((i) => decoded.setRevoked(i, true));
        const bitstring = this.isBitstringList(listVc);
        const updatedEncoded = bitstring ? await decoded.encodeMultibase() : await decoded.encode();

        // keep the list's own public id and format; only the bits and proof change
        const skeleton = this.listSkeleton(
          bitstring,
          (listVc.signed as any)?.id ?? statusListCredential,
          issuer,
          updatedEncoded
        );
        const signedList = await this.signList(skeleton, issuer);

        const res = await this.prisma.verifiableCredentials.updateMany({
          where: {
            id: statusListCredential,
            subject: { path: ['encodedList'], equals: encodedList },
          },
          data: {
            subject: signedList.credentialSubject as JwtCredentialSubject,
            proof: signedList.proof as Proof,
            signed: signedList as object,
          },
        });
        if (res.count === 1) return;
        this.logger.warn(`Status list ${statusListCredential} changed concurrently, retrying`);
      }
      throw new Error('too many concurrent updates');
    } catch (err) {
      this.logger.error('Error setting revocation bit', err);
      throw new InternalServerErrorException('Error updating status list');
    }
  }

  // Applies revocations that are REVOKED in the DB but not yet in the list
  // (statusListSynced=false): one re-sign per list, then marks them synced.
  // A failed list stays pending and is retried on the next call, so a failure
  // can no longer leave DB and list disagreeing for good.
  async applyPendingRevocations(statusListCredential?: string, limit = 500): Promise<number> {
    const pending = await this.prisma.verifiableCredentials.findMany({
      where: {
        status: VCStatus.REVOKED,
        statusListSynced: false,
        statusListIndex: { not: null },
        statusListCredential: statusListCredential ?? { not: null },
      },
      select: { id: true, issuer: true, statusListCredential: true, statusListIndex: true },
      take: limit,
    });
    const byList = new Map<string, typeof pending>();
    for (const c of pending) {
      byList.set(c.statusListCredential, [...(byList.get(c.statusListCredential) ?? []), c]);
    }
    let applied = 0;
    for (const [listId, creds] of byList) {
      try {
        await this.setRevokedBatch(listId, creds.map((c) => c.statusListIndex), creds[0].issuer);
        // One row per statement, in a fixed order: a single multi-row UPDATE
        // run by two workers locks rows in different orders and deadlocks.
        for (const id of creds.map((c) => c.id).sort()) {
          await this.prisma.verifiableCredentials.update({ where: { id }, data: { statusListSynced: true } });
        }
        applied += creds.length;
      } catch (err) {
        this.logger.error(`Could not apply ${creds.length} pending revocation(s) to ${listId}; will retry`, err);
      }
    }
    return applied;
  }

  private isBitstringList(listVc: { type: string[] }) {
    return [].concat(listVc.type).includes('BitstringStatusListCredential');
  }

  private async createNewList(issuer: string) {
    let credDID: ReadonlyArray<DIDDocument>;
    try {
      credDID = await this.identityUtilsService.generateDID(['status list']);
    } catch (err) {
      this.logger.error('Error generating DID for status list', err);
      throw new InternalServerErrorException('Error generating DID for status list');
    }
    const listId = credDID[0]?.id; // internal id (DB key); the signed list's id is publicRef(listId)
    const length = listLength();
    const list = this.rl.createList({ length });
    const skeleton = this.listSkeleton(true, this.publicRef(listId), issuer, await list.encodeMultibase());
    const signedList = await this.signList(skeleton, issuer);

    try {
      const existing = await this.prisma.revocationLists.findUnique({ where: { issuer } });
      const listFields = {
        latestRevocationListId: listId,
        lastCredentialIdx: 0,
        latestListFormat: BITSTRING,
        latestListLength: length,
      };
      await this.prisma.$transaction([
        this.prisma.verifiableCredentials.create({
          data: {
            id: listId,
            type: skeleton.type,
            issuer: skeleton.issuer as IssuerType as string,
            issuanceDate: skeleton.validFrom,
            expirationDate: '',
            subject: signedList.credentialSubject as JwtCredentialSubject,
            subjectId: (signedList.credentialSubject as JwtCredentialSubject).id,
            proof: signedList.proof as Proof,
            credential_schema: '',
            signed: signedList as object,
            tags: ['BitstringStatusListCredential', BITSTRING],
          },
        }),
        existing
          ? this.prisma.revocationLists.update({
              where: { issuer },
              data: { ...listFields, allRevocationLists: [listId, ...existing.allRevocationLists] },
            })
          : this.prisma.revocationLists.create({
              data: { issuer, ...listFields, allRevocationLists: [listId] },
            }),
      ]);
    } catch (err) {
      this.logger.error('Error persisting status list', err);
      throw new InternalServerErrorException('Error persisting status list');
    }
    return await this.prisma.revocationLists.findUnique({ where: { issuer } });
  }

  private listSkeleton(bitstring: boolean, id: string, issuer: string, encodedList: string): any {
    if (!bitstring) {
      return {
        '@context': [
          'https://www.w3.org/2018/credentials/v1',
          'https://w3id.org/vc-revocation-list-2020/v1',
        ],
        id,
        type: ['VerifiableCredential', 'RevocationList2020Credential'],
        issuer,
        issuanceDate: new Date().toISOString(),
        credentialSubject: { id, type: 'RevocationList2020', encodedList },
      };
    }
    return {
      '@context': ['https://www.w3.org/ns/credentials/v2'],
      id,
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      issuer,
      validFrom: new Date().toISOString(),
      credentialSubject: {
        id: `${id}#list`,
        type: BITSTRING,
        statusPurpose: 'revocation',
        encodedList,
        ttl: listTtlSeconds() * 1000, // W3C ttl is in milliseconds
      },
    };
  }

  // Returns the document the signer signed: it adds the suite context to @context
  // before signing, so it (not our skeleton) is what the signature verifies against.
  private async signList(skeleton: any, issuer: string) {
    const signed = (await this.identityUtilsService.signVC(
      skeleton as CredentialPayload,
      issuer
    )) as any;
    return repairSignedList({ ...skeleton, ...signed });
  }

  async getStatusListCredential(id: string) {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    if (!listVc) return null;
    return repairSignedList(listVc.signed as any);
  }

  // W3C list plus what the HTTP layer needs to serve it cacheably.
  async getStatusListCredentialWithMeta(id: string) {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    if (!listVc) return null;
    const encodedList = (listVc.subject as any)?.encodedList ?? '';
    return {
      signed: repairSignedList(listVc.signed as any),
      // changes whenever the list changes, so verifiers can revalidate cheaply
      etag: `"${sha256(`${id}|${encodedList}`).slice(0, 32)}"`,
      ttlSeconds: listTtlSeconds(),
    };
  }

  // IETF Token Status List view of the same bits: an issuer-signed statuslist+jwt
  // (draft-ietf-oauth-status-list). A signed token is reused until the list
  // changes or `ttl` passes, so verifier traffic does not cause a signature each.
  private tokenCache = new Map<string, { token: string; at: number }>();

  async getStatusListToken(
    id: string
  ): Promise<{ token: string; ttl: number; etag: string } | null> {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    if (!listVc) return null;
    const encodedList = (listVc.subject as any)?.encodedList;
    if (!encodedList) return null;
    const ttl = listTtlSeconds();
    const etag = `"${sha256(`${id}|${encodedList}|token`).slice(0, 32)}"`;
    const cached = this.tokenCache.get(etag);
    if (cached && Date.now() - cached.at < ttl * 1000) return { token: cached.token, ttl, etag };

    const decoded = await this.rl.decodeList({ encodedList });
    const issuer = listVc.issuer as string;
    const iat = Math.floor(Date.now() / 1000);
    const token = await this.identityUtilsService.signJwt(
      issuer,
      {
        iss: issuer,
        sub: statusListTokenUri(id),
        iat,
        exp: iat + TOKEN_EXP_SECONDS,
        ttl, // IETF ttl is in seconds
        status_list: { bits: 1, lst: decoded.encodeStatusList() },
      },
      { typ: 'statuslist+jwt' }
    );
    if (this.tokenCache.size > 500) this.tokenCache.clear();
    this.tokenCache.set(etag, { token, at: Date.now() });
    return { token, ttl, etag };
  }

  // Revocations in the DB that have not reached their list yet.
  async pendingStats(): Promise<{ count: number; oldestAgeMs: number | null }> {
    const where = {
      status: VCStatus.REVOKED,
      statusListSynced: false,
      statusListIndex: { not: null },
    };
    const [count, oldest] = await Promise.all([
      this.prisma.verifiableCredentials.count({ where }),
      this.prisma.verifiableCredentials.findFirst({
        where,
        orderBy: { updated_at: 'asc' },
        select: { updated_at: true },
      }),
    ]);
    const at = oldest?.updated_at ? new Date(oldest.updated_at).getTime() : null;
    return { count, oldestAgeMs: at === null ? null : Date.now() - at };
  }

  // Logs an alert when a revocation has been waiting too long. Returns whether it fired.
  async alertOnStalePending(): Promise<boolean> {
    const { count, oldestAgeMs } = await this.pendingStats();
    if (!count || oldestAgeMs === null || oldestAgeMs < alertAfterMs()) return false;
    this.logger.error(
      `STATUS_SYNC_ALERT ${count} revocation(s) not on their status list, oldest waiting ${Math.round(oldestAgeMs / 1000)}s`
    );
    return true;
  }

  // Full comparison of the database against every published list, both ways:
  //  - revoked in the DB but the bit is off: flagged and applied again
  //  - bit on but no revoked credential in the DB: reported, NEVER cleared
  //    (revocation is permanent; a person must look at it)
  async reconcile(): Promise<{ lists: number; reapplied: number; unexplainedBits: number }> {
    const rows = await this.prisma.revocationLists.findMany();
    let lists = 0;
    let reapplied = 0;
    let unexplainedBits = 0;
    for (const row of rows) {
      for (const listId of row.allRevocationLists) {
        const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id: listId } });
        const encodedList = (listVc?.subject as any)?.encodedList;
        if (!listVc || !encodedList) {
          this.logger.error(`STATUS_RECONCILE_ALERT list ${listId} of ${row.issuer} is missing or unreadable`);
          continue;
        }
        lists++;
        const decoded = await this.rl.decodeList({ encodedList });
        const setBits = new Set<number>();
        for (let i = 0; i < decoded.length; i++) if (decoded.isRevoked(i)) setBits.add(i);

        const revoked = await this.prisma.verifiableCredentials.findMany({
          where: { statusListCredential: listId, status: VCStatus.REVOKED, statusListIndex: { not: null } },
          select: { id: true, statusListIndex: true },
        });
        const missing = revoked.filter((c) => !setBits.has(c.statusListIndex));
        for (const id of missing.map((c) => c.id).sort()) {
          await this.prisma.verifiableCredentials.update({ where: { id }, data: { statusListSynced: false } });
        }
        if (missing.length) {
          await this.applyPendingRevocations(listId);
          reapplied += missing.length;
        }

        const explained = new Set(revoked.map((c) => c.statusListIndex));
        const unexplained = [...setBits].filter((i) => !explained.has(i));
        if (unexplained.length) {
          unexplainedBits += unexplained.length;
          this.logger.error(
            `STATUS_RECONCILE_ALERT list ${listId}: ${unexplained.length} bit(s) set with no revoked credential in the database (e.g. ${unexplained.slice(0, 10).join(', ')}); bits are never cleared automatically`
          );
        }
      }
    }
    return { lists, reapplied, unexplainedBits };
  }
}
