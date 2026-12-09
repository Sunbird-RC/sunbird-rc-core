import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaClient, VCStatus } from '@prisma/client';
import { IdentityUtilsService } from './identity.utils.service';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';
import { createHash, randomInt } from 'crypto';
import { listIdFromAddress, statusListBaseUrl, statusListTokenUri } from './status-list-uri';
import { CredentialPayload, DIDDocument, IssuerType, Proof } from 'vc.types';
import { JwtCredentialSubject } from 'src/app.interface';
import { StatusResult } from '../dto/verify-response.dto';
import { repairSignedList } from './status-list-repair';

export interface StatusCheckOutcome {
  result: StatusResult;
  reason?: string;
}

export function parseStatusListTtl(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 300;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 300;
}
const STATUS_LIST_VC_TYPES = ['RevocationList2020Credential', 'BitstringStatusListCredential'];
const isStatusListVc = (vc: { type?: string[] } | null | undefined): boolean =>
  !!vc?.type?.some((t) => STATUS_LIST_VC_TYPES.includes(t));

const MAX_CAS_ATTEMPTS = 5;
const MAX_RANDOM_TRIES = 50;
const BITSTRING = 'BitstringStatusList';
export type StatusPurpose = 'revocation' | 'suspension';
const listLength = () => Number(process.env.STATUS_LIST_LENGTH) || 131072;
const fillLimit = () => Number(process.env.STATUS_LIST_FILL_LIMIT) || 0.5;
const baseUrl = () => statusListBaseUrl();
const minListLength = () => Number(process.env.STATUS_LIST_MIN_LENGTH) || 131072;
const listTtlSeconds = () => parseStatusListTtl(process.env.STATUS_LIST_TTL);
const TOKEN_EXP_SECONDS = 24 * 60 * 60;
const alertAfterMs = () => Number(process.env.STATUS_SYNC_ALERT_AFTER_MS) || 15 * 60 * 1000;
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');

@Injectable()
export class StatusListService {
  private logger = new Logger(StatusListService.name);

  constructor(
    private readonly prisma: PrismaClient,
    private readonly rl: RevocationListImpl,
    private readonly identityUtilsService: IdentityUtilsService
  ) {}

  publicRef(listId: string): string {
    const base = baseUrl();
    return base ? `${base}/${encodeURIComponent(listId)}` : listId;
  }

  localListId(ref: string): string | null {
    return listIdFromAddress(ref);
  }

  //
  async allocateIndex(
    issuer: string,
    purpose: StatusPurpose = 'revocation'
  ): Promise<{ statusListCredential: string; index: number }> {
    for (let round = 0; round < 10; round++) {
      const info = await this.prisma.revocationLists.findUnique({
        where: { issuer_purpose: { issuer, purpose } },
      });
      if (!info || info.latestListFormat !== BITSTRING) {
        await this.rotateList(issuer, purpose, info?.latestRevocationListId);
        continue;
      }
      const listId = info.latestRevocationListId;
      const capacity = Math.max(1, Math.floor(info.latestListLength * fillLimit()));
      const index = await this.prisma.$transaction(
        async (tx) => {
          const slot = await tx.revocationLists.updateMany({
            where: { issuer, purpose, latestRevocationListId: listId, lastCredentialIdx: { lt: capacity } },
            data: { lastCredentialIdx: { increment: 1 } },
          });
          if (slot.count === 0) return null;
          for (let i = 0; i < MAX_RANDOM_TRIES; i++) {
            const idx = randomInt(info.latestListLength);
            const claimed = await tx.statusListAllocations.createMany({
              data: [{ listId, idx }],
              skipDuplicates: true,
            });
            if (claimed.count === 1) return idx;
          }
          throw new InternalServerErrorException('Could not reserve a status list index');
        },
        { maxWait: 30000, timeout: 30000 }
      );
      if (index === null) {
        await this.rotateList(issuer, purpose, listId);
        continue;
      }
      return { statusListCredential: listId, index };
    }
    throw new InternalServerErrorException('Could not allocate a status list');
  }

  // Gives back a position reserved by allocateIndex for a credential that was not issued.
  // A position that a stored credential holds is never released: if an insert failed on the
  // caller's side but was committed, handing the position out again would let revoking one
  // credential revoke another.
  async releaseIndex(listId: string, index: number, issuer: string, purpose: StatusPurpose = 'revocation') {
    await this.prisma.$transaction(async (tx) => {
      const held = await tx.verifiableCredentials.count({
        where:
          purpose === 'suspension'
            ? { suspensionListCredential: listId, suspensionListIndex: index }
            : { statusListCredential: listId, statusListIndex: index },
      });
      if (held > 0) return;
      const freed = await tx.statusListAllocations.deleteMany({ where: { listId, idx: index } });
      if (freed.count !== 1) return;
      await tx.revocationLists.updateMany({
        where: { issuer, purpose, latestRevocationListId: listId, lastCredentialIdx: { gt: 0 } },
        data: { lastCredentialIdx: { decrement: 1 } },
      });
    });
  }

  private rotating = new Map<string, Promise<void>>();

  private rotateList(issuer: string, purpose: StatusPurpose, observedListId?: string): Promise<void> {
    const key = `${issuer}|${purpose}`;
    const inflight = this.rotating.get(key);
    if (inflight !== undefined) return inflight;
    const p = this.doRotateList(issuer, purpose, observedListId).finally(() => this.rotating.delete(key));
    this.rotating.set(key, p);
    return p;
  }

  private async doRotateList(issuer: string, purpose: StatusPurpose, observedListId?: string) {
    const head = { issuer_purpose: { issuer, purpose } };
    const current = await this.prisma.revocationLists.findUnique({ where: head });
    if (current && observedListId && current.latestRevocationListId !== observedListId) return;
    try {
      await this.createNewList(issuer, purpose);
    } catch (err) {
      const now = await this.prisma.revocationLists.findUnique({ where: head });
      if (!now || now.latestRevocationListId === observedListId) throw err;
    }
  }

  buildCredentialStatus(statusListCredential: string, index: number, purpose: StatusPurpose = 'revocation') {
    const ref = this.publicRef(statusListCredential);
    return {
      id: `${ref}#${index}`,
      type: 'BitstringStatusListEntry',
      statusPurpose: purpose,
      statusListIndex: `${index}`,
      statusListCredential: ref,
    };
  }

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
      const purposes = [].concat(listVc.subject?.statusPurpose ?? 'revocation');
      if (!purposes.includes(purpose)) return notChecked('STATUS_VERIFICATION_ERROR');
      const decoded = await this.rl.decodeList({ encodedList });
      if (this.isBitstringList(listVc) && decoded.length < minListLength()) {
        return notChecked('STATUS_LIST_LENGTH_ERROR');
      }
      if (index < 0 || index >= decoded.length) return notChecked('RANGE_ERROR');
      return decoded.isRevoked(index)
        ? { result: 'FAILED', reason: purpose === 'suspension' ? 'SUSPENDED' : 'REVOKED' }
        : { result: 'OK' };
    } catch (err) {
      this.logger.error('Error reading status list', err);
      return notChecked('MALFORMED_VALUE_ERROR');
    }
  }

  async setRevoked(statusListCredential: string, index: number, issuer: string) {
    return this.setRevokedBatch(statusListCredential, [index], issuer);
  }

  async setRevokedBatch(statusListCredential: string, indexes: number[], issuer: string) {
    return this.writeBits(
      statusListCredential,
      indexes.map((index) => ({ index, value: true })),
      issuer,
      'revocation'
    );
  }

  async setSuspendedBatch(
    statusListCredential: string,
    updates: { index: number; value: boolean }[],
    issuer: string
  ) {
    return this.writeBits(statusListCredential, updates, issuer, 'suspension');
  }

  private async writeBits(
    statusListCredential: string,
    updates: { index: number; value: boolean }[],
    issuer: string,
    purpose: StatusPurpose
  ) {
    if (purpose === 'revocation' && updates.some((u) => !u.value)) {
      throw new InternalServerErrorException('A revocation bit is never turned off');
    }
    try {
      for (let attempt = 0; attempt < MAX_CAS_ATTEMPTS; attempt++) {
        const listVc = await this.prisma.verifiableCredentials.findUnique({
          where: { id: statusListCredential },
        });
        if (!listVc) throw new InternalServerErrorException('Status list credential not found');
        const listPurposes = [].concat((listVc.subject as any)?.statusPurpose ?? 'revocation');
        if (!listPurposes.includes(purpose)) {
          throw new InternalServerErrorException(`Status list ${statusListCredential} is not a ${purpose} list`);
        }
        const encodedList = (listVc.subject as any).encodedList;
        const decoded = await this.rl.decodeList({ encodedList });
        if (updates.every((u) => decoded.isRevoked(u.index) === u.value)) return;
        updates.forEach((u) => decoded.setRevoked(u.index, u.value));
        const bitstring = this.isBitstringList(listVc);
        const updatedEncoded = bitstring ? await decoded.encodeMultibase() : await decoded.encode();

        const skeleton = this.listSkeleton(
          bitstring,
          (listVc.signed as any)?.id ?? statusListCredential,
          issuer,
          updatedEncoded,
          purpose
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
      this.logger.error(`Error setting ${purpose} bit`, err);
      throw new InternalServerErrorException('Error updating status list');
    }
  }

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

  async applyPendingSuspensions(suspensionListCredential?: string, limit = 500): Promise<number> {
    const pending = await this.prisma.verifiableCredentials.findMany({
      where: {
        status: { in: [VCStatus.SUSPENDED, VCStatus.ISSUED] },
        suspensionListSynced: false,
        suspensionListIndex: { not: null },
        suspensionListCredential: suspensionListCredential ?? { not: null },
      },
      select: { id: true, issuer: true, status: true, suspensionListCredential: true, suspensionListIndex: true },
      take: limit,
    });
    const byList = new Map<string, typeof pending>();
    for (const c of pending) {
      byList.set(c.suspensionListCredential, [...(byList.get(c.suspensionListCredential) ?? []), c]);
    }
    let applied = 0;
    for (const [listId, creds] of byList) {
      try {
        await this.setSuspendedBatch(
          listId,
          creds.map((c) => ({ index: c.suspensionListIndex, value: c.status === VCStatus.SUSPENDED })),
          creds[0].issuer
        );
        for (const c of [...creds].sort((x, y) => (x.id < y.id ? -1 : 1))) {
          const done = await this.prisma.verifiableCredentials.updateMany({
            where: { id: c.id, status: c.status },
            data: { suspensionListSynced: true },
          });
          applied += done.count;
        }
      } catch (err) {
        this.logger.error(`Could not apply ${creds.length} pending suspension change(s) to ${listId}; will retry`, err);
      }
    }
    return applied;
  }

  private isBitstringList(listVc: { type: string[] }) {
    return [].concat(listVc.type).includes('BitstringStatusListCredential');
  }

  private async createNewList(issuer: string, purpose: StatusPurpose) {
    let credDID: ReadonlyArray<DIDDocument>;
    try {
      credDID = await this.identityUtilsService.generateIdentifier(['status list']);
    } catch (err) {
      this.logger.error('Error generating DID for status list', err);
      throw new InternalServerErrorException('Error generating DID for status list');
    }
    const listId = credDID[0]?.id;
    const length = listLength();
    const list = this.rl.createList({ length });
    const skeleton = this.listSkeleton(true, this.publicRef(listId), issuer, await list.encodeMultibase(), purpose);
    const signedList = await this.signList(skeleton, issuer);

    try {
      const head = { issuer_purpose: { issuer, purpose } };
      const existing = await this.prisma.revocationLists.findUnique({ where: head });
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
            tags: ['BitstringStatusListCredential', BITSTRING, purpose],
          },
        }),
        existing
          ? this.prisma.revocationLists.update({
              where: head,
              data: { ...listFields, allRevocationLists: [listId, ...existing.allRevocationLists] },
            })
          : this.prisma.revocationLists.create({
              data: { issuer, purpose, ...listFields, allRevocationLists: [listId] },
            }),
      ]);
    } catch (err) {
      this.logger.error('Error persisting status list', err);
      throw new InternalServerErrorException('Error persisting status list');
    }
    return await this.prisma.revocationLists.findUnique({ where: { issuer_purpose: { issuer, purpose } } });
  }

  private listSkeleton(
    bitstring: boolean,
    id: string,
    issuer: string,
    encodedList: string,
    purpose: StatusPurpose = 'revocation'
  ): any {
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
        statusPurpose: purpose,
        encodedList,
        ttl: listTtlSeconds() * 1000,
      },
    };
  }

  private async signList(skeleton: any, issuer: string) {
    const signed = (await this.identityUtilsService.signVC(
      skeleton as CredentialPayload,
      issuer
    )) as any;
    return repairSignedList({ ...skeleton, ...signed });
  }

  async getStatusListCredentialWithMeta(id: string) {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    if (!listVc || !isStatusListVc(listVc)) return null;
    const encodedList = (listVc.subject as any)?.encodedList ?? '';
    return {
      signed: repairSignedList(listVc.signed as any),
      etag: `"${sha256(`${id}|${encodedList}`).slice(0, 32)}"`,
      ttlSeconds: listTtlSeconds(),
    };
  }

  private tokenCache = new Map<string, { token: string; at: number }>();

  async getStatusListToken(
    id: string
  ): Promise<{ token: string; ttl: number; etag: string } | null> {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    if (!listVc || !isStatusListVc(listVc)) return null;
    const encodedList = (listVc.subject as any)?.encodedList;
    if (!encodedList) return null;
    if (!([].concat((listVc.subject as any)?.statusPurpose ?? 'revocation') as string[]).includes('revocation')) return null;
    const ttl = listTtlSeconds();
    const suspendedRows = await this.prisma.verifiableCredentials.findMany({
      where: { statusListCredential: id, status: VCStatus.SUSPENDED },
      select: { statusListIndex: true },
    });
    const suspended = suspendedRows.map((r) => r.statusListIndex).filter((i) => i !== null && i !== undefined).sort((a, b) => a - b);
    const etag = `"${sha256(`${id}|${encodedList}|token2|${suspended.join(',')}`).slice(0, 32)}"`;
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
        ttl,
        status_list: { bits: 2, lst: decoded.encodeStatusList2Bit(suspended) },
      },
      { typ: 'statuslist+jwt' }
    );
    if (this.tokenCache.size > 500) this.tokenCache.clear();
    this.tokenCache.set(etag, { token, at: Date.now() });
    return { token, ttl, etag };
  }

  async pendingStats(): Promise<{ count: number; oldestAgeMs: number | null }> {
    const revocations = {
      status: VCStatus.REVOKED,
      statusListSynced: false,
      statusListIndex: { not: null },
    };
    const suspensions = {
      status: { in: [VCStatus.SUSPENDED, VCStatus.ISSUED] },
      suspensionListSynced: false,
      suspensionListIndex: { not: null },
    };
    const [rc, sc, ro, so] = await Promise.all([
      this.prisma.verifiableCredentials.count({ where: revocations }),
      this.prisma.verifiableCredentials.count({ where: suspensions }),
      this.prisma.verifiableCredentials.findFirst({
        where: revocations,
        orderBy: { updated_at: 'asc' },
        select: { updated_at: true },
      }),
      this.prisma.verifiableCredentials.findFirst({
        where: suspensions,
        orderBy: { updated_at: 'asc' },
        select: { updated_at: true },
      }),
    ]);
    const times = [ro, so]
      .map((r) => (r?.updated_at ? new Date(r.updated_at).getTime() : null))
      .filter((t): t is number => t !== null);
    return { count: rc + sc, oldestAgeMs: times.length ? Date.now() - Math.min(...times) : null };
  }

  async alertOnStalePending(): Promise<boolean> {
    const { count, oldestAgeMs } = await this.pendingStats();
    if (!count || oldestAgeMs === null || oldestAgeMs < alertAfterMs()) return false;
    this.logger.error(
      `STATUS_SYNC_ALERT ${count} status change(s) not on their status list, oldest waiting ${Math.round(oldestAgeMs / 1000)}s`
    );
    return true;
  }

  async reconcile(): Promise<{ lists: number; reapplied: number; unexplainedBits: number }> {
    const rows = await this.prisma.revocationLists.findMany();
    let lists = 0;
    let reapplied = 0;
    let unexplainedBits = 0;
    for (const row of rows) {
      const suspension = row.purpose === 'suspension';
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

        let known: Set<number>;
        if (suspension) {
          const held = await this.prisma.verifiableCredentials.findMany({
            where: { suspensionListCredential: listId, suspensionListIndex: { not: null } },
            select: { id: true, status: true, suspensionListIndex: true },
          });
          known = new Set(held.map((c) => c.suspensionListIndex));
          const wrong = held.filter(
            (c) => c.status !== VCStatus.REVOKED && setBits.has(c.suspensionListIndex) !== (c.status === VCStatus.SUSPENDED)
          );
          for (const id of wrong.map((c) => c.id).sort()) {
            await this.prisma.verifiableCredentials.update({ where: { id }, data: { suspensionListSynced: false } });
          }
          if (wrong.length) {
            await this.applyPendingSuspensions(listId);
            reapplied += wrong.length;
          }
        } else {
          const revoked = await this.prisma.verifiableCredentials.findMany({
            where: { statusListCredential: listId, status: VCStatus.REVOKED, statusListIndex: { not: null } },
            select: { id: true, statusListIndex: true },
          });
          known = new Set(revoked.map((c) => c.statusListIndex));
          const missing = revoked.filter((c) => !setBits.has(c.statusListIndex));
          for (const id of missing.map((c) => c.id).sort()) {
            await this.prisma.verifiableCredentials.update({ where: { id }, data: { statusListSynced: false } });
          }
          if (missing.length) {
            await this.applyPendingRevocations(listId);
            reapplied += missing.length;
          }
        }

        const unexplained = [...setBits].filter((i) => !known.has(i));
        if (unexplained.length) {
          unexplainedBits += unexplained.length;
          this.logger.error(
            `STATUS_RECONCILE_ALERT list ${listId}: ${unexplained.length} bit(s) set with no matching credential in the database (e.g. ${unexplained.slice(0, 10).join(', ')}); bits are never cleared automatically`
          );
        }
      }
    }
    return { lists, reapplied, unexplainedBits };
  }
}
