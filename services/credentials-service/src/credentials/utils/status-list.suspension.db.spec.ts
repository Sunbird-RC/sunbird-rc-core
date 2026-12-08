import { PrismaClient, VCStatus } from '@prisma/client';
import { ConflictException } from '@nestjs/common';
import { StatusListService } from './status-list.service';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';
import { CredentialsService } from '../credentials.service';

// C2 against a real Postgres with all migrations applied. Skipped unless
// STATUS_DB_TEST_URL is set (see status-list.db.spec.ts for how).
const url = process.env.STATUS_DB_TEST_URL;
const maybe = url ? describe : describe.skip;
jest.setTimeout(120000);

maybe('suspension and reinstatement against a real database', () => {
  let prisma: PrismaClient;
  let lists: StatusListService;
  let creds: CredentialsService;
  const issuer = `did:test:c2-issuer-${Date.now()}`;
  let n = 0;
  const identity: any = {
    generateIdentifier: async () => [{ id: `did:test:c2-list-${Date.now()}-${n++}` }],
    signVC: async () => ({ proof: { type: 'TestProof', proofValue: 'sig' } }),
    signJwt: async (_did: any, payload: any) => `h.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.s`,
  };

  // a credential that holds a revocation position and a suspension position
  const issue = async (over: any = {}) => {
    const rev = await lists.allocateIndex(issuer);
    const sus = await lists.allocateIndex(issuer, 'suspension');
    const row = await prisma.verifiableCredentials.create({
      data: {
        id: `did:test:c2-cred-${Date.now()}-${n++}`,
        type: ['VerifiableCredential'],
        issuer,
        issuanceDate: new Date().toISOString(),
        subject: { id: 'did:test:s' },
        subjectId: 'did:test:s',
        credential_schema: 's',
        statusListCredential: rev.statusListCredential,
        statusListIndex: rev.index,
        suspensionListCredential: sus.statusListCredential,
        suspensionListIndex: sus.index,
        ...over,
      },
    });
    return row;
  };
  const susBit = async (row: any) => (await lists.checkBit(row.suspensionListCredential, row.suspensionListIndex, 'suspension')).result;
  const revBit = async (row: any) => (await lists.checkBit(row.statusListCredential, row.statusListIndex, 'revocation')).result;
  const history = (id: string) => prisma.credentialStatusEvents.findMany({ where: { credentialId: id }, orderBy: { createdAt: 'asc' } });
  const who = { reasonCode: 'OTHER', note: 'test' };

  beforeAll(async () => {
    // The token's address needs a base URL (a missing one fails fast).
    process.env.CREDENTIAL_SERVICE_BASE_URL = process.env.CREDENTIAL_SERVICE_BASE_URL || 'http://localhost:3000';
    prisma = new PrismaClient({ datasources: { db: { url } } });
    lists = new StatusListService(prisma, new RevocationListImpl(), identity);
    creds = new CredentialsService(prisma, identity, {} as any, {} as any, {} as any, lists);
    process.env.STATUS_LIST_ENABLED = 'true';
    (creds as any).statusListEnabled = true;
    const mine = { startsWith: 'did:test:c2-' };
    await prisma.credentialStatusEvents.deleteMany({ where: { credentialId: mine } });
    await prisma.statusListAllocations.deleteMany({ where: { listId: mine } });
    await prisma.verifiableCredentials.deleteMany({ where: { issuer: { startsWith: 'did:test:c2-' } } });
    await prisma.revocationLists.deleteMany({ where: { issuer: { startsWith: 'did:test:c2-' } } });
  }, 60000);
  afterAll(async () => {
    delete process.env.STATUS_LIST_ENABLED;
    await prisma.$disconnect();
  });

  it('the IETF token shows suspended as 2 straight from the database, and revoked as 1', async () => {
    const a = await issue();
    const list = a.statusListCredential;
    const valueOf = async (idx: number) => {
      const t = await lists.getStatusListToken(list);
      const p = JSON.parse(Buffer.from(t.token.split('.')[1], 'base64url').toString());
      expect(p.status_list.bits).toBe(2);
      const bytes = require('zlib').inflateSync(Buffer.from(p.status_list.lst, 'base64url'));
      return { v: (bytes[(idx * 2) >> 3] >> ((idx * 2) & 7)) & 3, etag: t.etag };
    };
    const ok = await valueOf(a.statusListIndex);
    expect(ok.v).toBe(0);
    await creds.suspendCredential(a.id, who);
    const sus = await valueOf(a.statusListIndex);
    expect(sus.v).toBe(2);
    expect(sus.etag).not.toBe(ok.etag);
    await creds.reinstateCredential(a.id, who);
    expect((await valueOf(a.statusListIndex)).v).toBe(0);
    await creds.suspendCredential(a.id, who);
    await creds.revokeCredential(a.id, who);
    expect((await valueOf(a.statusListIndex)).v).toBe(1);
  }, 60000);

  it('an issuer gets one revocation list and one suspension list, kept apart', async () => {
    const a = await lists.allocateIndex(issuer);
    const b = await lists.allocateIndex(issuer, 'suspension');
    expect(a.statusListCredential).not.toBe(b.statusListCredential);
    const heads = await prisma.revocationLists.findMany({ where: { issuer } });
    expect(heads.map((h) => h.purpose).sort()).toEqual(['revocation', 'suspension']);
    const susList = await prisma.verifiableCredentials.findUnique({ where: { id: b.statusListCredential } });
    expect((susList.subject as any).statusPurpose).toBe('suspension');
  });

  it('30 concurrent suspension allocations all get different positions', async () => {
    const got = await Promise.all(Array.from({ length: 30 }, () => lists.allocateIndex(issuer, 'suspension')));
    const keys = got.map((g) => `${g.statusListCredential}:${g.index}`);
    expect(new Set(keys).size).toBe(30);
  });

  it('suspend sets the bit, reinstate clears it, and the history says who and why', async () => {
    const row = await issue();
    expect(await susBit(row)).toBe('OK');

    await creds.suspendCredential(row.id, who);
    expect(await susBit(row)).toBe('FAILED');
    expect((await prisma.verifiableCredentials.findUnique({ where: { id: row.id } })).suspensionListSynced).toBe(true);

    await creds.reinstateCredential(row.id, who);
    expect(await susBit(row)).toBe('OK');
    expect((await prisma.verifiableCredentials.findUnique({ where: { id: row.id } })).status).toBe('ISSUED');

    const events = await creds.getStatusHistory(row.id);
    expect(events.map((e) => [e.action, e.fromStatus, e.toStatus, e.reasonCode, e.note])).toEqual([
      ['SUSPEND', 'ISSUED', 'SUSPENDED', 'OTHER', 'test'],
      ['REINSTATE', 'SUSPENDED', 'ISSUED', 'OTHER', 'test'],
    ]);
  });

  it('revoking a suspended credential sets the revocation bit; it can then never be reinstated', async () => {
    const row = await issue();
    await creds.suspendCredential(row.id, who);
    await creds.revokeCredential(row.id, who);
    expect(await revBit(row)).toBe('FAILED');
    expect((await prisma.verifiableCredentials.findUnique({ where: { id: row.id } })).status).toBe('REVOKED');
    await expect(creds.reinstateCredential(row.id, who)).rejects.toThrow(/Revocation is permanent/);
    await expect(creds.suspendCredential(row.id, who)).rejects.toThrow(ConflictException);
    expect(await revBit(row)).toBe('FAILED'); // still revoked
    expect((await history(row.id)).map((e) => e.action)).toEqual(['SUSPEND', 'REVOKE']);
  });

  it('reinstating can never reach a revocation bit: the lists are separate', async () => {
    const revoked = await issue();
    const other = await issue();
    await creds.revokeCredential(revoked.id, who);
    await creds.suspendCredential(other.id, who);
    await creds.reinstateCredential(other.id, who);
    expect(await revBit(revoked)).toBe('FAILED');
  });

  it('10 identical suspend requests at once: exactly one wins, the rest get 409, one history entry', async () => {
    const row = await issue();
    const results = await Promise.allSettled(Array.from({ length: 10 }, () => creds.suspendCredential(row.id, who)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];
    expect(rejected).toHaveLength(9);
    expect(rejected.every((r) => r.reason instanceof ConflictException)).toBe(true);
    expect(await history(row.id)).toHaveLength(1);
    expect(await susBit(row)).toBe('FAILED');
  });

  it('a revoke and a suspend racing: the end state is consistent with the history', async () => {
    const row = await issue();
    await Promise.allSettled([creds.suspendCredential(row.id, who), creds.revokeCredential(row.id, who)]);
    const final = await prisma.verifiableCredentials.findUnique({ where: { id: row.id } });
    expect(final.status).toBe('REVOKED'); // revocation always ends up winning
    expect(await revBit(row)).toBe('FAILED');
    await expect(creds.reinstateCredential(row.id, who)).rejects.toThrow(ConflictException);
  });

  it('many suspensions and reinstatements on one list at once leave every bit equal to its credential state', async () => {
    const rows = [];
    for (let i = 0; i < 12; i++) rows.push(await issue());
    // first half suspended, then every even one reinstated, all concurrently within each step
    await Promise.allSettled(rows.slice(0, 8).map((r) => creds.suspendCredential(r.id, who)));
    await Promise.allSettled(rows.filter((_, i) => i < 8 && i % 2 === 0).map((r) => creds.reinstateCredential(r.id, who)));
    await lists.applyPendingSuspensions(); // the worker's pass finishes whatever a CAS conflict left pending
    for (const [i, r] of rows.entries()) {
      const expected = i < 8 && i % 2 === 1 ? 'FAILED' : 'OK';
      expect(await susBit(r)).toBe(expected);
    }
    const pending = await prisma.verifiableCredentials.count({
      where: { issuer, suspensionListSynced: false, status: { in: [VCStatus.SUSPENDED, VCStatus.ISSUED] } },
    });
    expect(pending).toBe(0);
  });

  it('a list write that fails leaves the change pending, and the worker pass completes it', async () => {
    const row = await issue();
    const spy = jest.spyOn(lists, 'applyPendingSuspensions').mockRejectedValueOnce(new Error('identity down'));
    await creds.suspendCredential(row.id, who); // the immediate attempt fails; the state change still stands
    spy.mockRestore();
    const pending = await prisma.verifiableCredentials.findUnique({ where: { id: row.id } });
    expect(pending.status).toBe('SUSPENDED');
    expect(pending.suspensionListSynced).toBe(false);
    expect(await susBit(row)).toBe('OK'); // the list has not caught up yet
    // a verifier by id already sees it as suspended: the stored state can only add a failure
    await lists.applyPendingSuspensions();
    expect(await susBit(row)).toBe('FAILED');
  });

  it('reconcile repairs a suspension list in both directions, and never touches a revocation bit', async () => {
    const wrongOn = await issue(); // ISSUED, but the bit gets switched on by hand
    const wrongOff = await issue(); // SUSPENDED, but the bit is off
    await prisma.verifiableCredentials.update({ where: { id: wrongOff.id }, data: { status: 'SUSPENDED' } });
    await lists.setSuspendedBatch(wrongOn.suspensionListCredential, [{ index: wrongOn.suspensionListIndex, value: true }], issuer);
    const revoked = await issue();
    await creds.revokeCredential(revoked.id, who);

    await lists.reconcile();
    await lists.applyPendingSuspensions();

    expect(await susBit(wrongOn)).toBe('OK');
    expect(await susBit(wrongOff)).toBe('FAILED');
    expect(await revBit(revoked)).toBe('FAILED');
  });

  it('a suspension list is not served as an IETF token, but its W3C form is public data', async () => {
    const row = await issue();
    expect(await lists.getStatusListToken(row.suspensionListCredential)).toBeNull();
    const meta = await lists.getStatusListCredentialWithMeta(row.suspensionListCredential);
    expect((meta.signed as any).credentialSubject.statusPurpose).toBe('suspension');
  });

  it('the migration seeds the reason list, and the service reads it from the table', async () => {
    const out = await creds.getStatusReasons();
    expect(out.REVOKE.map((r) => r.code)).toEqual(['ISSUED_IN_ERROR', 'FRAUD', 'CREDENTIAL_LOST_OR_STOLEN', 'HOLDER_REQUEST', 'NO_LONGER_ELIGIBLE', 'OTHER']);
    expect(out.SUSPEND.map((r) => r.code)).toEqual(['UNDER_INVESTIGATION', 'HOLDER_REQUEST', 'PENDING_DOCUMENTS', 'ADMINISTRATIVE_HOLD', 'OTHER']);
    expect(out.REINSTATE.map((r) => r.code)).toEqual(['INVESTIGATION_CLEARED', 'ISSUE_RESOLVED', 'HOLDER_REQUEST', 'SUSPENDED_IN_ERROR', 'OTHER']);
    expect(out.REVOKE[0]).toMatchObject({ label: 'Issued in error' });
    expect(out.REVOKE[0].description).toEqual(expect.any(String));
  });

  it('switching a code off refuses it at once, switching it on accepts it again, and history keeps old codes', async () => {
    const row = await issue();
    const key = { action_code: { action: 'SUSPEND', code: 'PENDING_DOCUMENTS' } };
    await creds.suspendCredential(row.id, { reasonCode: 'PENDING_DOCUMENTS' });
    await creds.reinstateCredential(row.id, who);
    await prisma.statusReasons.update({ where: key, data: { active: false } });
    try {
      expect((await creds.getStatusReasons('suspend')).SUSPEND.map((r) => r.code)).not.toContain('PENDING_DOCUMENTS');
      await expect(creds.suspendCredential(row.id, { reasonCode: 'PENDING_DOCUMENTS' })).rejects.toThrow(/reasonCode is required/);
      expect((await creds.getStatusHistory(row.id)).map((e) => e.reasonCode)).toEqual(['PENDING_DOCUMENTS', 'OTHER']);
    } finally {
      await prisma.statusReasons.update({ where: key, data: { active: true } });
    }
    await expect(creds.suspendCredential(row.id, { reasonCode: 'PENDING_DOCUMENTS' })).resolves.toMatchObject({ status: 'SUSPENDED' });
  });

  it('a new row is a new code, and it is shown in sortOrder', async () => {
    const row = await issue();
    await prisma.statusReasons.create({ data: { action: 'SUSPEND', code: 'AUDIT_HOLD', label: 'Audit hold', sortOrder: 5 } });
    try {
      const list = (await creds.getStatusReasons('suspend')).SUSPEND;
      expect(list[0]).toMatchObject({ code: 'AUDIT_HOLD', label: 'Audit hold', description: null });
      await expect(creds.suspendCredential(row.id, { reasonCode: 'AUDIT_HOLD', note: 'q4 audit' })).resolves.toMatchObject({ reasonCode: 'AUDIT_HOLD' });
    } finally {
      await prisma.statusReasons.delete({ where: { action_code: { action: 'SUSPEND', code: 'AUDIT_HOLD' } } });
    }
  });

  it('changes made in the same millisecond come back in the order they happened, without the seq column', async () => {
    const row = await issue();
    const at = new Date();
    // ids sort the opposite way to insertion, so only seq can give the right order
    for (const [id, action, from, to] of [
      ['zzz', 'SUSPEND', 'ISSUED', 'SUSPENDED'],
      ['mmm', 'REINSTATE', 'SUSPENDED', 'ISSUED'],
      ['aaa', 'SUSPEND', 'ISSUED', 'SUSPENDED'],
      ['000', 'REVOKE', 'SUSPENDED', 'REVOKED'],
    ]) {
      await prisma.credentialStatusEvents.create({
        data: { id: `${row.id}-${id}`, credentialId: row.id, action, fromStatus: from, toStatus: to, reasonCode: 'OTHER', createdAt: at },
      });
    }
    const events = await creds.getStatusHistory(row.id);
    expect(events.map((e) => e.action)).toEqual(['SUSPEND', 'REINSTATE', 'SUSPEND', 'REVOKE']);
    expect(events.every((e) => !('seq' in e))).toBe(true);
  });
});
