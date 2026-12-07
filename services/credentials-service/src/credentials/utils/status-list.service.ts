import { Injectable, InternalServerErrorException, Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { IdentityUtilsService } from './identity.utils.service';
import { statusListTokenUri } from './status-list-uri';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';
import { CredentialPayload, DIDDocument, IssuerType, Proof } from 'vc.types';
import { JwtCredentialSubject } from 'src/app.interface';

const LIST_LENGTH = Number(process.env.STATUS_LIST_LENGTH) || 100000;
// How long a verifier may cache a status list token before re-fetching
// (surfaced as the token's `ttl` claim and the response's Cache-Control
// max-age). A revocation reaches verifiers within this window.
// STATUS_LIST_TTL=0 is honoured (no caching); only an unset, empty or
// invalid value falls back to 300.
export function parseStatusListTtl(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === '') return 300;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : 300;
}
const STATUS_LIST_TTL = parseStatusListTtl(process.env.STATUS_LIST_TTL);
const STATUS_LIST_VC_TYPE = 'RevocationList2020Credential';
// A fetched token stays valid for 24h (`exp` = `iat` + 24h) so an old
// token cannot be replayed forever; verifiers are still expected to
// re-fetch after `ttl`.
const STATUS_LIST_TOKEN_EXP_SECONDS = 24 * 60 * 60;

// StatusList / RevocationList2020 handling, wired into issue / verify / revoke.
// This finally makes the previously-dead bitstring code active:
//  - allocateIndex(): reserve a bit for a newly issued VC (any format)
//  - buildCredentialStatus(): the `credentialStatus` block embedded in the VC
//  - setRevoked(): flip the bit + re-sign the status-list credential
//  - isRevoked(): consulted inside verifyCredential
@Injectable()
export class StatusListService {
  private logger = new Logger(StatusListService.name);
  // Signed status list tokens by list id, reused for `ttl` so verifier
  // traffic does not cost one decode + one signature per request. Per
  // instance: a revocation handled by another instance shows within `ttl`.
  private tokenCache = new Map<string, { value: { token: string; ttl: number }; expires: number }>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly rl: RevocationListImpl,
    private readonly identityUtilsService: IdentityUtilsService
  ) {}

  // Reserve the next free index in the issuer's status list, creating the list
  // (and its signed StatusList credential) on first use.
  //
  // Allocation is a compare-and-swap loop rather than a plain read-then-write:
  // two concurrent callers reading the same `lastCredentialIdx` must not both
  // walk away believing they own it. `updateMany`'s `where` re-checks
  // `lastCredentialIdx` still equals what we just read, so only one of two
  // racing callers' updates actually matches a row (count === 1); the loser
  // retries and reads whatever index the winner left behind.
  //
  // Rollover (list full) and first-ever allocation for an issuer both loop
  // back through this same CAS instead of returning an index directly — that
  // was the other half of the bug: returning `index: 0` right after
  // `createNewList()` (which itself sets `lastCredentialIdx: 0`) without ever
  // bumping the counter meant the *next* call read 0 again and handed out the
  // same index twice.
  async allocateIndex(
    issuer: string
  ): Promise<{ statusListCredential: string; index: number }> {
    for (;;) {
      const info = await this.prisma.revocationLists.findUnique({ where: { issuer } });
      if (!info) {
        await this.createNewList(issuer);
        continue;
      }
      const index = info.lastCredentialIdx;
      if (index >= LIST_LENGTH - 1) {
        await this.createNewList(issuer);
        continue;
      }
      const result = await this.prisma.revocationLists.updateMany({
        where: { issuer, lastCredentialIdx: index },
        data: { lastCredentialIdx: index + 1 },
      });
      if (result.count === 1) {
        return { statusListCredential: info.latestRevocationListId, index };
      }
      // Lost the race — someone else already advanced the counter. Retry.
    }
  }

  buildCredentialStatus(statusListCredential: string, index: number) {
    return {
      id: `${statusListCredential}#${index}`,
      type: 'RevocationList2020Status',
      revocationListIndex: `${index}`,
      revocationListCredential: statusListCredential,
    };
  }

  async isRevoked(statusListCredential: string, index: number): Promise<boolean> {
    try {
      const listVc = await this.prisma.verifiableCredentials.findUnique({
        where: { id: statusListCredential },
      });
      if (!listVc) return false;
      const encodedList = (listVc.subject as any)?.encodedList;
      if (!encodedList) return false;
      const decoded = await this.rl.decodeList({ encodedList });
      return !!decoded.isRevoked(index);
    } catch (err) {
      this.logger.error('Error checking revocation status', err);
      return false;
    }
  }

  async setRevoked(statusListCredential: string, index: number, issuer: string) {
    try {
      const listVc = await this.prisma.verifiableCredentials.findUnique({
        where: { id: statusListCredential },
      });
      if (!listVc) throw new InternalServerErrorException('Status list credential not found');
      const encodedList = (listVc.subject as any).encodedList;
      const decoded = await this.rl.decodeList({ encodedList });
      decoded.setRevoked(index, true);
      const updatedEncoded = await decoded.encode();

      const skeleton = this.listSkeleton(statusListCredential, issuer, updatedEncoded);
      const proof = await this.signList(skeleton, issuer);
      skeleton.proof = proof;

      await this.prisma.verifiableCredentials.update({
        where: { id: statusListCredential },
        data: {
          subject: skeleton.credentialSubject as JwtCredentialSubject,
          proof: proof as Proof,
          signed: skeleton as object,
        },
      });
      this.tokenCache.delete(statusListCredential);
    } catch (err) {
      this.logger.error('Error setting revocation bit', err);
      throw new InternalServerErrorException('Error updating status list');
    }
  }

  private async createNewList(issuer: string) {
    let credDID: ReadonlyArray<DIDDocument>;
    try {
      credDID = await this.identityUtilsService.generateIdentifier(['status list']);
    } catch (err) {
      this.logger.error('Error generating DID for status list', err);
      throw new InternalServerErrorException('Error generating DID for status list');
    }
    const id = credDID[0]?.id;
    const list = this.rl.createList({ length: LIST_LENGTH });
    const encodedList = await list.encode();
    const skeleton = this.listSkeleton(id, issuer, encodedList);
    skeleton.proof = await this.signList(skeleton, issuer);

    try {
      const existing = await this.prisma.revocationLists.findUnique({ where: { issuer } });
      await this.prisma.$transaction([
        this.prisma.verifiableCredentials.create({
          data: {
            id: skeleton.id,
            type: skeleton.type,
            issuer: skeleton.issuer as IssuerType as string,
            issuanceDate: skeleton.issuanceDate,
            expirationDate: '',
            subject: skeleton.credentialSubject as JwtCredentialSubject,
            subjectId: (skeleton.credentialSubject as JwtCredentialSubject).id,
            proof: skeleton.proof as Proof,
            credential_schema: '',
            signed: skeleton as object,
            tags: ['RevocationList2020Credential', 'RevocationList2020'],
          },
        }),
        existing
          ? this.prisma.revocationLists.update({
              where: { issuer },
              data: {
                latestRevocationListId: skeleton.id,
                lastCredentialIdx: 0,
                allRevocationLists: [skeleton.id, ...existing.allRevocationLists],
              },
            })
          : this.prisma.revocationLists.create({
              data: {
                issuer,
                latestRevocationListId: skeleton.id,
                lastCredentialIdx: 0,
                allRevocationLists: [skeleton.id],
              },
            }),
      ]);
    } catch (err) {
      this.logger.error('Error persisting status list', err);
      throw new InternalServerErrorException('Error persisting status list');
    }
    return await this.prisma.revocationLists.findUnique({ where: { issuer } });
  }

  private listSkeleton(id: string, issuer: string, encodedList: string): any {
    return {
      '@context': [
        'https://www.w3.org/2018/credentials/v1',
        'https://w3id.org/vc-revocation-list-2020/v1',
      ],
      id,
      type: ['VerifiableCredential', 'RevocationList2020Credential'],
      issuer,
      issuanceDate: new Date().toISOString(),
      credentialSubject: {
        id,
        type: 'RevocationList2020',
        encodedList,
      },
      proof: {},
    };
  }

  private async signList(skeleton: any, issuer: string) {
    const signed = (await this.identityUtilsService.signVC(
      skeleton as CredentialPayload,
      issuer
    )) as any;
    return signed?.proof;
  }

  async getStatusListCredential(id: string) {
    const listVc = await this.prisma.verifiableCredentials.findUnique({ where: { id } });
    // Public route: serve status list credentials only, never other rows.
    if (!listVc || !listVc.type?.includes(STATUS_LIST_VC_TYPE)) return null;
    return listVc.signed;
  }

  // IETF Token Status List view of the same DB bitstring that backs the
  // W3C RevocationList2020 credential: an issuer-signed statuslist+jwt,
  // generated on each request so it always reflects current revocations.
  // The signing key is the list issuer's, so the signature resolves from
  // the issuer's DID. Returns null when the list does not exist.
  async getStatusListToken(
    id: string
  ): Promise<{ token: string; ttl: number } | null> {
    const cached = this.tokenCache.get(id);
    if (cached && cached.expires > Date.now()) return cached.value;
    const listVc = await this.prisma.verifiableCredentials.findUnique({
      where: { id },
    });
    // The token is signed with the issuer's key: sign status lists only.
    if (!listVc || !listVc.type?.includes(STATUS_LIST_VC_TYPE)) return null;
    const encodedList = (listVc.subject as any)?.encodedList;
    if (!encodedList) return null;
    const decoded = await this.rl.decodeList({ encodedList });
    const issuer = listVc.issuer as string;
    const iat = Math.floor(Date.now() / 1000);
    const payload = {
      iss: issuer,
      sub: statusListTokenUri(id),
      iat,
      exp: iat + STATUS_LIST_TOKEN_EXP_SECONDS,
      ttl: STATUS_LIST_TTL,
      status_list: {
        bits: 1,
        lst: decoded.encodeStatusList(),
      },
    };
    const token = await this.identityUtilsService.signJwt(issuer, payload, {
      typ: 'statuslist+jwt',
    });
    const value = { token, ttl: STATUS_LIST_TTL };
    if (STATUS_LIST_TTL > 0) {
      this.tokenCache.set(id, { value, expires: Date.now() + STATUS_LIST_TTL * 1000 });
    }
    return value;
  }
}
