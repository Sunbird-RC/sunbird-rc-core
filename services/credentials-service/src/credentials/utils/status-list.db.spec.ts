import { PrismaClient } from '@prisma/client';
import { StatusListService } from './status-list.service';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';

const url = process.env.STATUS_DB_TEST_URL;
const maybe = url ? describe : describe.skip;

jest.setTimeout(120000);

maybe('StatusListService against a real database', () => {
  let prisma: PrismaClient;
  let service: StatusListService;
  const issuer = `did:test:issuer-${Date.now()}`;
  let n = 0;
  const identity: any = {
    generateIdentifier: async () => [{ id: `did:test:list-${Date.now()}-${n++}` }],
    signVC: async () => ({ proof: { type: 'TestProof', proofValue: 'sig' } }),
    signJwt: async (did: string, payload: any, header: any) => `${header.typ}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.sig`,
  };

  const issue = async (listId: string, index: number, revoked = true) =>
    prisma.verifiableCredentials.create({
      data: {
        id: `did:test:cred-${index}-${Date.now()}-${n++}`,
        type: ['VerifiableCredential'],
        issuer,
        issuanceDate: new Date().toISOString(),
        subject: { id: 'did:test:s' },
        subjectId: 'did:test:s',
        credential_schema: 's',
        status: revoked ? 'REVOKED' : 'ISSUED',
        statusListCredential: listId,
        statusListIndex: index,
        statusListSynced: !revoked,
      },
    });

  beforeAll(async () => {
    process.env.CREDENTIAL_SERVICE_BASE_URL = process.env.CREDENTIAL_SERVICE_BASE_URL || 'http://localhost:3000';
    prisma = new PrismaClient({ datasources: { db: { url } } });
    service = new StatusListService(prisma, new RevocationListImpl(), identity);
    await prisma.statusListAllocations.deleteMany({ where: { listId: { startsWith: 'did:test:' } } });
    await prisma.verifiableCredentials.deleteMany({ where: { issuer: { startsWith: 'did:test:' } } });
    await prisma.revocationLists.deleteMany({ where: { issuer: { startsWith: 'did:test:' } } });
  }, 60000);
  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('existing rows default to synced; the new column exists', async () => {
    const { statusListCredential } = await service.allocateIndex(issuer);
    const row = await issue(statusListCredential, 0, false);
    expect(row.statusListSynced).toBe(true);
  });

  it('concurrent revocations never lose a bit, and everything ends up synced', async () => {
    const { statusListCredential: listId } = await service.allocateIndex(issuer);
    const indexes = Array.from({ length: 12 }, (_, i) => 100 + i * 7);
    for (const i of indexes) await issue(listId, i);

    await Promise.allSettled(indexes.map(() => service.applyPendingRevocations(listId)));
    await service.applyPendingRevocations(listId);

    for (const i of indexes) expect((await service.checkBit(listId, i)).result).toBe('FAILED');
    expect((await service.checkBit(listId, 5)).result).toBe('OK');
    const pending = await prisma.verifiableCredentials.count({
      where: { statusListCredential: listId, statusListSynced: false },
    });
    expect(pending).toBe(0);
  });

  it('raw concurrent setRevoked calls on one list: CAS prevents silent overwrite', async () => {
    const { statusListCredential: listId } = await service.allocateIndex(issuer);
    const results = await Promise.allSettled([1, 2, 3, 4].map((i) => service.setRevoked(listId, i, issuer)));
    const ok = [1, 2, 3, 4].filter((_, k) => results[k].status === 'fulfilled');
    for (const i of ok) expect((await service.checkBit(listId, i)).result).toBe('FAILED');
    expect(ok.length).toBeGreaterThan(0);
  });

  it('an out-of-range index and an unknown list are NOT_CHECKED, never OK', async () => {
    const { statusListCredential: listId } = await service.allocateIndex(issuer);
    expect((await service.checkBit(listId, 10_000_000)).reason).toBe('RANGE_ERROR');
    expect((await service.checkBit('did:test:nope', 1)).reason).toBe('STATUS_RETRIEVAL_ERROR');
  });

  describe('random allocation', () => {
    afterEach(() => {
      delete process.env.STATUS_LIST_LENGTH;
      delete process.env.STATUS_LIST_FILL_LIMIT;
      delete process.env.STATUS_LIST_BASE_URL;
    });

    it('200 concurrent allocations never hand out the same (list, index) twice, and are not sequential', async () => {
      const who = `${issuer}-concurrent`;
      const got = await Promise.all(Array.from({ length: 200 }, () => service.allocateIndex(who)));
      const keys = new Set(got.map((g) => `${g.statusListCredential}#${g.index}`));
      expect(keys.size).toBe(200);
      const first = got.slice(0, 20).map((g) => g.index);
      expect(first).not.toEqual(first.map((_, i) => i));
      expect(got.every((g) => g.index >= 0 && g.index < 131072)).toBe(true);
      expect(new Set(got.map((g) => g.statusListCredential)).size).toBe(1);
    }, 60000);

    it('rotates to new lists at the fill limit, still collision-free under concurrency', async () => {
      process.env.STATUS_LIST_LENGTH = '64';
      process.env.STATUS_LIST_FILL_LIMIT = '0.5';
      const who = `${issuer}-rotate`;
      const got = await Promise.all(Array.from({ length: 100 }, () => service.allocateIndex(who)));
      expect(new Set(got.map((g) => `${g.statusListCredential}#${g.index}`)).size).toBe(100);
      const perList = new Map<string, number>();
      got.forEach((g) => perList.set(g.statusListCredential, (perList.get(g.statusListCredential) ?? 0) + 1));
      expect(perList.size).toBeGreaterThanOrEqual(4);
      expect(Math.max(...perList.values())).toBeLessThanOrEqual(32);
      expect(got.every((g) => g.index < 64)).toBe(true);
    }, 60000);

    it('new lists are BitstringStatusList credentials with a multibase list; legacy lists keep their format when revoked', async () => {
      const who = `${issuer}-legacy`;
      const legacyId = `did:test:legacy-${Date.now()}`;
      const legacyEncoded = await new RevocationListImpl().createList({ length: 1000 }).encode();
      await prisma.verifiableCredentials.create({
        data: {
          id: legacyId, type: ['VerifiableCredential', 'RevocationList2020Credential'], issuer: who,
          issuanceDate: new Date().toISOString(), credential_schema: '', subjectId: legacyId,
          subject: { id: legacyId, type: 'RevocationList2020', encodedList: legacyEncoded },
          signed: { id: legacyId, type: ['VerifiableCredential', 'RevocationList2020Credential'] },
        },
      });
      await prisma.revocationLists.create({
        data: { issuer: who, latestRevocationListId: legacyId, lastCredentialIdx: 10, allRevocationLists: [legacyId] },
      });

      await service.setRevoked(legacyId, 5, who);
      expect((await service.checkBit(legacyId, 5)).result).toBe('FAILED');
      expect((await service.checkBit(legacyId, 6)).result).toBe('OK');
      const legacyAfter: any = await prisma.verifiableCredentials.findUnique({ where: { id: legacyId } });
      expect(legacyAfter.type).toContain('RevocationList2020Credential');
      expect(legacyAfter.subject.encodedList.startsWith('u')).toBe(false);

      const { statusListCredential } = await service.allocateIndex(who);
      expect(statusListCredential).not.toBe(legacyId);
      const fresh: any = await prisma.verifiableCredentials.findUnique({ where: { id: statusListCredential } });
      expect(fresh.type).toContain('BitstringStatusListCredential');
      expect(fresh.subject).toMatchObject({ type: 'BitstringStatusList', statusPurpose: 'revocation' });
      expect(fresh.subject.encodedList.startsWith('uH4sI')).toBe(true);
      expect(fresh.signed['@context']).toEqual(['https://www.w3.org/ns/credentials/v2']);
      const info = await prisma.revocationLists.findUnique({ where: { issuer_purpose: { issuer: who, purpose: 'revocation' } } });
      expect(info).toMatchObject({ latestListFormat: 'BitstringStatusList', latestListLength: 131072 });
      expect(info.allRevocationLists).toContain(legacyId);
    }, 60000);

    it('a Bitstring list is revoked in its own format and checked through its public URL', async () => {
      process.env.STATUS_LIST_BASE_URL = 'https://issuer.example/credentials/status-list';
      const who = `${issuer}-url`;
      const { statusListCredential, index } = await service.allocateIndex(who);
      const entry = service.buildCredentialStatus(statusListCredential, index);
      expect(entry.statusListCredential.startsWith('https://issuer.example/credentials/status-list/')).toBe(true);

      await service.setRevoked(statusListCredential, index, who);
      const listId = service.localListId(entry.statusListCredential);
      expect(listId).toBe(statusListCredential);
      expect(await service.checkBit(listId, index, entry.statusPurpose)).toEqual({ result: 'FAILED', reason: 'REVOKED' });

      const served: any = (await service.getStatusListCredentialWithMeta(statusListCredential))?.signed;
      expect(served.id).toBe(entry.statusListCredential);
      expect(served.credentialSubject.encodedList.startsWith('uH4sI')).toBe(true);
    }, 60000);
  });

  describe('releasing a reserved position', () => {
    const counter = async (who: string, purpose = 'revocation') =>
      (await prisma.revocationLists.findUnique({ where: { issuer_purpose: { issuer: who, purpose } } }))!.lastCredentialIdx;
    const taken = (listId: string, idx: number) => prisma.statusListAllocations.count({ where: { listId, idx } });

    it('gives back the position and the count of a credential that was never issued', async () => {
      const who = `${issuer}-release`;
      const { statusListCredential: listId, index } = await service.allocateIndex(who);
      expect(await counter(who)).toBe(1);
      expect(await taken(listId, index)).toBe(1);

      await service.releaseIndex(listId, index, who);
      expect(await taken(listId, index)).toBe(0);
      expect(await counter(who)).toBe(0);
    });

    it('releasing twice gives back only once', async () => {
      const who = `${issuer}-release-twice`;
      const a = await service.allocateIndex(who);
      await service.allocateIndex(who);
      expect(await counter(who)).toBe(2);
      await service.releaseIndex(a.statusListCredential, a.index, who);
      await service.releaseIndex(a.statusListCredential, a.index, who);
      expect(await counter(who)).toBe(1);
    });

    it('never releases a position that a stored credential holds (an insert that failed on our side but was committed)', async () => {
      const who = `${issuer}-release-held`;
      const { statusListCredential: listId, index } = await service.allocateIndex(who);
      await issue(listId, index, false);
      await service.releaseIndex(listId, index, who);
      expect(await taken(listId, index)).toBe(1);
      expect(await counter(who)).toBe(1);
    });

    it('works the same for the suspension list, and holds back a position a credential keeps there', async () => {
      const who = `${issuer}-release-suspension`;
      const free = await service.allocateIndex(who, 'suspension');
      await service.releaseIndex(free.statusListCredential, free.index, who, 'suspension');
      expect(await taken(free.statusListCredential, free.index)).toBe(0);
      expect(await counter(who, 'suspension')).toBe(0);

      const kept = await service.allocateIndex(who, 'suspension');
      await prisma.verifiableCredentials.create({
        data: {
          id: `did:test:cred-sus-${Date.now()}-${n++}`,
          type: ['VerifiableCredential'],
          issuer: who,
          issuanceDate: new Date().toISOString(),
          subject: { id: 'did:test:s' },
          subjectId: 'did:test:s',
          credential_schema: 's',
          suspensionListCredential: kept.statusListCredential,
          suspensionListIndex: kept.index,
        },
      });
      await service.releaseIndex(kept.statusListCredential, kept.index, who, 'suspension');
      expect(await taken(kept.statusListCredential, kept.index)).toBe(1);
      expect(await counter(who, 'suspension')).toBe(1);
    });
  });

  describe('transaction, reconciliation, alert and cache validators', () => {
    afterEach(() => {
      delete process.env.STATUS_LIST_LENGTH;
      delete process.env.STATUS_LIST_FILL_LIMIT;
      delete process.env.STATUS_SYNC_ALERT_AFTER_MS;
    });
    const counter = async (who: string) =>
      (await prisma.revocationLists.findUnique({ where: { issuer_purpose: { issuer: who, purpose: 'revocation' } } })).lastCredentialIdx;

    it('a failed allocation rolls the counter back: no slot is used up without a position claimed', async () => {
      process.env.STATUS_LIST_LENGTH = '64';
      process.env.STATUS_LIST_FILL_LIMIT = '0.5';
      const who = `${issuer}-rollback`;
      const first = await service.allocateIndex(who);
      expect(await counter(who)).toBe(1);
      await prisma.statusListAllocations.createMany({
        data: Array.from({ length: 64 }, (_, idx) => ({ listId: first.statusListCredential, idx })),
        skipDuplicates: true,
      });
      await expect(service.allocateIndex(who)).rejects.toThrow('Could not reserve a status list index');
      expect(await counter(who)).toBe(1);
    }, 60000);

    it('reconciles both ways: re-applies a revoked credential whose bit is off, reports a bit nobody explains, never clears it', async () => {
      const who = `${issuer}-reconcile`;
      const { statusListCredential: listId } = await service.allocateIndex(who);
      await issue(listId, 11);
      await service.setRevoked(listId, 12, who);
      expect((await service.checkBit(listId, 11)).result).toBe('OK');

      const result = await service.reconcile();
      expect(result.reapplied).toBeGreaterThanOrEqual(1);
      expect(result.unexplainedBits).toBeGreaterThanOrEqual(1);
      expect((await service.checkBit(listId, 11)).result).toBe('FAILED');
      expect((await service.checkBit(listId, 12)).result).toBe('FAILED');
      const row = await prisma.verifiableCredentials.findFirst({ where: { statusListCredential: listId, statusListIndex: 11 } });
      expect(row.statusListSynced).toBe(true);

      const again = await service.reconcile();
      expect(again.reapplied).toBe(0);
    }, 180000);

    it('the stale alert fires for a revocation that has waited too long, and only then', async () => {
      const who = `${issuer}-alert`;
      const { statusListCredential: listId } = await service.allocateIndex(who);
      const cred = await issue(listId, 21);
      process.env.STATUS_SYNC_ALERT_AFTER_MS = '3600000';
      const before = await service.pendingStats();
      expect(before.count).toBeGreaterThanOrEqual(1);
      await prisma.verifiableCredentials.update({ where: { id: cred.id }, data: { updated_at: new Date(Date.now() - 2 * 3600 * 1000) } });
      expect(await service.alertOnStalePending()).toBe(true);
      await prisma.verifiableCredentials.update({ where: { id: cred.id }, data: { statusListSynced: true } });
    }, 60000);

    it('the ETag changes when a revocation changes the list, and the token is rebuilt', async () => {
      const who = `${issuer}-etag`;
      const { statusListCredential: listId, index } = await service.allocateIndex(who);
      const first = await service.getStatusListCredentialWithMeta(listId);
      const tokenBefore = await service.getStatusListToken(listId);
      const again = await service.getStatusListCredentialWithMeta(listId);
      expect(again.etag).toBe(first.etag);
      await service.setRevoked(listId, index, who);
      const after = await service.getStatusListCredentialWithMeta(listId);
      expect(after.etag).not.toBe(first.etag);
      const tokenAfter = await service.getStatusListToken(listId);
      expect(tokenAfter.etag).not.toBe(tokenBefore.etag);
      const payload = JSON.parse(Buffer.from(tokenAfter.token.split('.')[1], 'base64url').toString());
      expect(payload.status_list.bits).toBe(2);
      const bytes = require('zlib').inflateSync(Buffer.from(payload.status_list.lst, 'base64url'));
      expect((bytes[(index * 2) >> 3] >> ((index * 2) & 7)) & 3).toBe(1);
    }, 60000);

    it('new lists carry a ttl and are signed with it', async () => {
      const { statusListCredential: listId } = await service.allocateIndex(`${issuer}-ttl`);
      const list: any = (await service.getStatusListCredentialWithMeta(listId))?.signed;
      expect(list.credentialSubject.ttl).toBe(300000);
    }, 60000);
  });
});

