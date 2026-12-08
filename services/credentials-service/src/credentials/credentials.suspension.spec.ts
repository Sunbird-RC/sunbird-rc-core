import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { VCStatus } from '@prisma/client';
import { CredentialsService } from './credentials.service';

// C2: suspend / reinstate / revoke and how verification reports them.
// Every dependency is mocked; no database or other service is needed.
const services: CredentialsService[] = [];
afterAll(async () => {
  await Promise.all(services.map((s) => s.init()));
});

const WHO = { reasonCode: 'OTHER', note: 'under investigation' };

// the rows the migration seeds into StatusReasons
const seed = (action: string, codes: string[]) => codes.map((code, i) => ({ action, code, label: code, description: null, active: true, sortOrder: (i + 1) * 10 }));
const SEEDED = [
  ...seed('REVOKE', ['ISSUED_IN_ERROR', 'FRAUD', 'CREDENTIAL_LOST_OR_STOLEN', 'HOLDER_REQUEST', 'NO_LONGER_ELIGIBLE', 'OTHER']),
  ...seed('SUSPEND', ['UNDER_INVESTIGATION', 'HOLDER_REQUEST', 'PENDING_DOCUMENTS', 'ADMINISTRATIVE_HOLD', 'OTHER']),
  ...seed('REINSTATE', ['INVESTIGATION_CLEARED', 'ISSUE_RESOLVED', 'HOLDER_REQUEST', 'SUSPENDED_IN_ERROR', 'OTHER']),
];
const reasonsTable = (rows: any[]) => ({
  findMany: jest.fn(async ({ where }: any) =>
    rows.filter((r) => (where.active === undefined || r.active === where.active) && (!where.action || r.action === where.action))
  ),
});
const REASON_CODES: Record<string, string[]> = {};
SEEDED.forEach((r) => (REASON_CODES[r.action] ||= []).push(r.code));

const buildState = (row: any = {}, reasonRows: any[] = SEEDED) => {
  process.env.STATUS_LIST_ENABLED = 'true';
  const current = {
    status: VCStatus.ISSUED,
    suspensionListCredential: 'sus-list',
    suspensionListIndex: 5,
    ...row,
  };
  const tx = {
    verifiableCredentials: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    credentialStatusEvents: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma: any = {
    verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(current) },
    statusReasons: reasonsTable(reasonRows),
    credentialStatusEvents: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn(async (fn: any) => fn(tx)),
  };
  const statusList = { applyPendingSuspensions: jest.fn().mockResolvedValue(1) };
  const service = new CredentialsService(prisma, {} as any, {} as any, {} as any, {} as any, statusList as any);
  services.push(service);
  return { service, prisma, tx, statusList };
};

afterAll(() => delete process.env.STATUS_LIST_ENABLED);

describe('CredentialsService.suspendCredential', () => {
  it('ISSUED -> SUSPENDED, pending on its list, with the history entry in the same transaction', async () => {
    const { service, tx, prisma } = buildState();
    const res = await service.suspendCredential('c1', WHO);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(tx.verifiableCredentials.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', status: 'ISSUED' }, // only if it is still ISSUED
      data: { status: 'SUSPENDED', suspensionListSynced: false, updated_at: expect.any(Date) },
    });
    expect(tx.credentialStatusEvents.create).toHaveBeenCalledWith({
      data: { credentialId: 'c1', action: 'SUSPEND', fromStatus: 'ISSUED', toStatus: 'SUSPENDED', ...WHO },
    });
    expect(res).toMatchObject({ id: 'c1', status: 'SUSPENDED', previousStatus: 'ISSUED', action: 'SUSPEND', ...WHO });
  });

  it('applies it to the suspension list straight away', async () => {
    const { service, statusList } = buildState();
    await service.suspendCredential('c1', WHO);
    expect(statusList.applyPendingSuspensions).toHaveBeenCalledWith('sus-list');
  });

  it('still succeeds when the list update fails: the database state stands and the worker retries', async () => {
    const { service, statusList } = buildState();
    statusList.applyPendingSuspensions.mockRejectedValue(new Error('identity down'));
    await expect(service.suspendCredential('c1', WHO)).resolves.toMatchObject({ status: 'SUSPENDED' });
  });

  it('is refused (409) for a credential issued without a suspension entry; nothing is written', async () => {
    const { service, tx } = buildState({ suspensionListCredential: null, suspensionListIndex: null });
    await expect(service.suspendCredential('c1', WHO)).rejects.toThrow(ConflictException);
    await expect(service.suspendCredential('c1', WHO)).rejects.toThrow(/without a suspension entry/);
    expect(tx.verifiableCredentials.updateMany).not.toHaveBeenCalled();
    expect(tx.credentialStatusEvents.create).not.toHaveBeenCalled();
  });

  it.each([
    [VCStatus.SUSPENDED, /must be ISSUED/],
    [VCStatus.PENDING, /must be ISSUED/],
    [VCStatus.REVOKED, /Revocation is permanent/],
  ])('is refused (409) from %s', async (status, message) => {
    const { service, tx } = buildState({ status });
    await expect(service.suspendCredential('c1', WHO)).rejects.toThrow(ConflictException);
    await expect(service.suspendCredential('c1', WHO)).rejects.toThrow(message);
    expect(tx.credentialStatusEvents.create).not.toHaveBeenCalled();
  });

  it('an unknown credential is a 404', async () => {
    const { service, prisma } = buildState();
    prisma.verifiableCredentials.findUnique.mockResolvedValue(null);
    await expect(service.suspendCredential('nope', WHO)).rejects.toThrow(NotFoundException);
  });

  it('two requests racing: the one that finds the state already changed gets 409 and writes no history', async () => {
    const { service, tx } = buildState();
    tx.verifiableCredentials.updateMany.mockResolvedValue({ count: 0 });
    await expect(service.suspendCredential('c1', WHO)).rejects.toThrow(ConflictException);
    expect(tx.credentialStatusEvents.create).not.toHaveBeenCalled();
  });

  it.each([
    [{}, /reasonCode is required for suspend/],
    [{ note: 'only a note' }, /reasonCode is required for suspend/],
    [{ reasonCode: '' }, /reasonCode is required for suspend/],
    [{ reasonCode: '   ' }, /reasonCode is required for suspend/],
    [{ reasonCode: 5 }, /reasonCode is required for suspend/],
    [{ reasonCode: 'made_up' }, /reasonCode is required for suspend/],
    [{ reasonCode: 'under_investigation' }, /reasonCode is required for suspend/],
    [{ reasonCode: 'FRAUD' }, /reasonCode is required for suspend/],
    [{ reasonCode: 'OTHER', note: 5 }, /note must be text/],
    [{ reasonCode: 'OTHER', note: 'x'.repeat(501) }, /note must be text of up to 500/],
  ])('a reason code from the list is required: %j is a 400 and nothing is read or written', async (body: any, message) => {
    const { service, prisma } = buildState();
    await expect(service.suspendCredential('c1', body)).rejects.toThrow(BadRequestException);
    await expect(service.suspendCredential('c1', body)).rejects.toThrow(message);
    expect(prisma.verifiableCredentials.findUnique).not.toHaveBeenCalled();
  });

  it('the 400 lists the codes that are allowed', async () => {
    const { service } = buildState();
    await expect(service.suspendCredential('c1', {})).rejects.toThrow('UNDER_INVESTIGATION, HOLDER_REQUEST, PENDING_DOCUMENTS, ADMINISTRATIVE_HOLD, OTHER');
  });
});

describe('the reason list comes from the database', () => {
  it('getStatusReasons groups the active rows by action, in display order', async () => {
    const { service } = buildState();
    const out = await service.getStatusReasons();
    expect(Object.keys(out)).toEqual(['REVOKE', 'SUSPEND', 'REINSTATE']);
    expect(out.REVOKE.map((r) => r.code)).toEqual(REASON_CODES.REVOKE);
    expect(out.SUSPEND[0]).toEqual({ code: 'UNDER_INVESTIGATION', label: 'UNDER_INVESTIGATION', description: null });
  });

  it('?action= narrows it, and is not case sensitive', async () => {
    const { service } = buildState();
    expect(Object.keys(await service.getStatusReasons('suspend'))).toEqual(['SUSPEND']);
    expect(Object.keys(await service.getStatusReasons('Revoke'))).toEqual(['REVOKE']);
  });

  it('an unknown action is a 400', async () => {
    const { service } = buildState();
    await expect(service.getStatusReasons('delete')).rejects.toThrow(BadRequestException);
  });

  it('only active rows are offered', async () => {
    const rows = SEEDED.map((r) => (r.action === 'SUSPEND' && r.code === 'PENDING_DOCUMENTS' ? { ...r, active: false } : r));
    const { service } = buildState({}, rows);
    expect((await service.getStatusReasons('suspend')).SUSPEND.map((r) => r.code)).not.toContain('PENDING_DOCUMENTS');
  });

  it('a code switched off in the table is refused, with no deployment', async () => {
    const rows = SEEDED.map((r) => (r.action === 'SUSPEND' && r.code === 'PENDING_DOCUMENTS' ? { ...r, active: false } : r));
    const { service } = buildState({}, rows);
    await expect(service.suspendCredential('c1', { reasonCode: 'PENDING_DOCUMENTS' })).rejects.toThrow(BadRequestException);
    await expect(service.suspendCredential('c1', { reasonCode: 'HOLDER_REQUEST' })).resolves.toMatchObject({ status: 'SUSPENDED' });
  });

  it('a code added to the table is accepted, with no deployment', async () => {
    const rows = [...SEEDED, { action: 'SUSPEND', code: 'AUDIT_HOLD', label: 'Audit hold', description: null, active: true, sortOrder: 90 }];
    const { service } = buildState({}, rows);
    await expect(service.suspendCredential('c1', { reasonCode: 'AUDIT_HOLD' })).resolves.toMatchObject({ reasonCode: 'AUDIT_HOLD' });
  });

  it('with an empty table every code is refused', async () => {
    const { service } = buildState({}, []);
    await expect(service.suspendCredential('c1', { reasonCode: 'OTHER' })).rejects.toThrow(BadRequestException);
  });
});

describe('reason codes and note', () => {
  it.each(Object.entries(REASON_CODES).flatMap(([action, codes]) => codes.map((c) => [action, c])))(
    '%s accepts %s',
    async (action: any, code: any) => {
      const { service } = buildState({ status: action === 'REINSTATE' ? 'SUSPENDED' : 'ISSUED' });
      const call = { REVOKE: 'revokeCredential', SUSPEND: 'suspendCredential', REINSTATE: 'reinstateCredential' }[action as string];
      if (action === 'REVOKE') jest.spyOn(service as any, 'revokeWithPrevious').mockResolvedValue({ credential: { status: 'REVOKED' }, previousStatus: 'ISSUED' });
      const res = await (service as any)[call]('c1', { reasonCode: code });
      expect(res).toMatchObject({ action, reasonCode: code, note: null });
    }
  );

  it.each([
    ['suspendCredential', 'FRAUD'],
    ['reinstateCredential', 'UNDER_INVESTIGATION'],
    ['revokeCredential', 'ADMINISTRATIVE_HOLD'],
  ])('%s refuses %s, a code that belongs to another action', async (method, code) => {
    const { service } = buildState();
    await expect((service as any)[method]('c1', { reasonCode: code })).rejects.toThrow(BadRequestException);
  });

  it('the note is optional, trimmed, and an empty note is stored as null', async () => {
    const { service, tx } = buildState();
    await service.suspendCredential('c1', { reasonCode: 'OTHER', note: '   needs a closer look   ' });
    expect(tx.credentialStatusEvents.create.mock.calls[0][0].data).toMatchObject({ reasonCode: 'OTHER', note: 'needs a closer look' });
    const again = buildState();
    await again.service.suspendCredential('c1', { reasonCode: 'OTHER', note: '    ' });
    expect(again.tx.credentialStatusEvents.create.mock.calls[0][0].data.note).toBeNull();
  });

  it('exactly 500 characters of note are accepted', async () => {
    const { service } = buildState();
    await expect(service.suspendCredential('c1', { reasonCode: 'OTHER', note: 'n'.repeat(500) })).resolves.toMatchObject({ status: 'SUSPENDED' });
  });

  it('the code is trimmed before it is checked', async () => {
    const { service } = buildState();
    await expect(service.suspendCredential('c1', { reasonCode: '  HOLDER_REQUEST  ' })).resolves.toMatchObject({ reasonCode: 'HOLDER_REQUEST' });
  });
});

describe('CredentialsService.reinstateCredential', () => {
  it('SUSPENDED -> ISSUED, pending on its list, with history', async () => {
    const { service, tx, statusList } = buildState({ status: VCStatus.SUSPENDED });
    const res = await service.reinstateCredential('c1', WHO);
    expect(tx.verifiableCredentials.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', status: 'SUSPENDED' },
      data: { status: 'ISSUED', suspensionListSynced: false, updated_at: expect.any(Date) },
    });
    expect(tx.credentialStatusEvents.create).toHaveBeenCalledWith({
      data: { credentialId: 'c1', action: 'REINSTATE', fromStatus: 'SUSPENDED', toStatus: 'ISSUED', ...WHO },
    });
    expect(statusList.applyPendingSuspensions).toHaveBeenCalledWith('sus-list');
    expect(res).toMatchObject({ status: 'ISSUED', previousStatus: 'SUSPENDED', action: 'REINSTATE' });
  });

  it('a REVOKED credential can never be reinstated: 409, and nothing is written', async () => {
    const { service, tx, statusList } = buildState({ status: VCStatus.REVOKED });
    await expect(service.reinstateCredential('c1', WHO)).rejects.toThrow(/Revocation is permanent/);
    expect(tx.verifiableCredentials.updateMany).not.toHaveBeenCalled();
    expect(tx.credentialStatusEvents.create).not.toHaveBeenCalled();
    expect(statusList.applyPendingSuspensions).not.toHaveBeenCalled();
  });

  it('an ISSUED credential has nothing to reinstate: 409', async () => {
    const { service } = buildState({ status: VCStatus.ISSUED });
    await expect(service.reinstateCredential('c1', WHO)).rejects.toThrow(/must be SUSPENDED/);
  });
});

describe('CredentialsService.revokeCredential', () => {
  it('needs who and why, then revokes through the same path as DELETE and records them', async () => {
    const { service } = buildState();
    const spy = jest.spyOn(service as any, 'revokeWithPrevious').mockResolvedValue({ credential: { status: 'REVOKED' }, previousStatus: 'SUSPENDED' } as any);
    await expect(service.revokeCredential('c1', {})).rejects.toThrow(BadRequestException);
    expect(spy).not.toHaveBeenCalled();
    const res = await service.revokeCredential('c1', WHO);
    expect(spy).toHaveBeenCalledWith('c1', WHO.reasonCode, WHO.note);
    expect(res).toMatchObject({ id: 'c1', status: 'REVOKED', previousStatus: 'SUSPENDED', action: 'REVOKE', ...WHO });
  });
});

describe('CredentialsService.getStatusHistory', () => {
  it('lists the events oldest first', async () => {
    const { service, prisma } = buildState();
    prisma.credentialStatusEvents.findMany.mockResolvedValue([{ action: 'SUSPEND', seq: 7 }]);
    // seq is only for ordering and is not part of the response
    await expect(service.getStatusHistory('c1')).resolves.toEqual([{ action: 'SUSPEND' }]);
    expect(prisma.credentialStatusEvents.findMany).toHaveBeenCalledWith({
      where: { credentialId: 'c1' },
      orderBy: [{ createdAt: 'asc' }, { seq: 'asc' }],
    });
  });

  it('an unknown credential is a 404', async () => {
    const { service, prisma } = buildState();
    prisma.verifiableCredentials.findUnique.mockResolvedValue(null);
    await expect(service.getStatusHistory('nope')).rejects.toThrow(NotFoundException);
  });
});

// ---- verification ----
const entry = (purpose: string, list: string, index: number) => ({
  id: `https://me/status-list/${list}#${index}`,
  type: 'BitstringStatusListEntry',
  statusPurpose: purpose,
  statusListIndex: String(index),
  statusListCredential: `https://me/status-list/${list}`,
});
const BOTH = [entry('revocation', 'rev', 1), entry('suspension', 'sus', 2)];
const JWT = 'aaa.bbb.ccc';
const SDJWT = 'aaa.bbb.ccc~disclosure~';

const buildVerify = (bits: Record<string, any>) => {
  process.env.STATUS_LIST_ENABLED = 'true';
  process.env.ALLOW_UNCHECKED_STATUS = 'false';
  const identity = {
    verifyJwt: jest.fn().mockResolvedValue({ verified: true, payload: { vc: { credentialStatus: BOTH } } }),
    verifySdJwt: jest.fn(),
  };
  const statusList = {
    // the answer depends on which list is asked about
    checkBit: jest.fn(async (list: string) => bits[list] ?? { result: 'OK' }),
    localListId: jest.fn((ref: string) => ref.replace('https://me/status-list/', '')),
  };
  const service = new CredentialsService({} as any, identity as any, {} as any, {} as any, {} as any, statusList as any);
  services.push(service);
  return { service, identity, statusList };
};

describe('verification with a revocation entry and a suspension entry', () => {
  afterAll(() => delete process.env.ALLOW_UNCHECKED_STATUS);

  it('both bits off: OK, and both purposes are reported OK', async () => {
    const { service, statusList } = buildVerify({});
    const res: any = await service.verifyCredential(JWT);
    expect(statusList.checkBit.mock.calls.map((c: any[]) => [c[0], c[2]])).toEqual([
      ['rev', 'revocation'],
      ['sus', 'suspension'],
    ]);
    expect(res.checks[0]).toMatchObject({ status: 'OK', revoked: 'OK', suspended: 'OK' });
    expect(res.verified).toBe(true);
  });

  it('suspension bit on: FAILED/SUSPENDED, revoked stays OK (it is suspended, not revoked)', async () => {
    const { service } = buildVerify({ sus: { result: 'FAILED', reason: 'SUSPENDED' } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ status: 'FAILED', statusAccepted: false, revoked: 'OK', suspended: 'NOK' });
    expect(res.checks[0].statusDetails).toEqual([
      { purpose: 'revocation', result: 'OK' },
      { purpose: 'suspension', result: 'FAILED', reason: 'SUSPENDED' },
    ]);
    expect(res.verified).toBe(false);
  });

  it('revocation bit on: FAILED/REVOKED, suspended stays OK', async () => {
    const { service } = buildVerify({ rev: { result: 'FAILED', reason: 'REVOKED' } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ status: 'FAILED', revoked: 'NOK', suspended: 'OK' });
    expect(res.verified).toBe(false);
  });

  it('an unreadable suspension list is NOT_CHECKED and rejected: the credential promised that check', async () => {
    const { service } = buildVerify({ sus: { result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ status: 'NOT_CHECKED', statusAccepted: false });
    expect(res.checks[0].suspended).toBeUndefined();
    expect(res.verified).toBe(false);
  });

  it('a credential with only a revocation entry (issued before C2) has no suspended field and verifies as before', async () => {
    const { service, identity } = buildVerify({});
    identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: { credentialStatus: BOTH[0] } } });
    const res: any = await service.verifyCredential(JWT);
    expect(res.checks[0]).toMatchObject({ status: 'OK', revoked: 'OK' });
    expect(res.checks[0].suspended).toBeUndefined();
    expect(res.verified).toBe(true);
  });

  describe('by id: for suspension the stored state decides both ways', () => {
    it('SUSPENDED in the database fails even when the list has not caught up (bit still off)', async () => {
      const { service } = buildVerify({});
      const res: any = await service.verifyCredential(JWT, VCStatus.SUSPENDED);
      expect(res.status).toBe('SUSPENDED');
      expect(res.checks[0]).toMatchObject({ status: 'FAILED', suspended: 'NOK', revoked: 'OK' });
      expect(res.verified).toBe(false);
    });

    it('ISSUED in the database wins over a suspension bit still on (reinstated, list not caught up)', async () => {
      const { service } = buildVerify({ sus: { result: 'FAILED', reason: 'SUSPENDED' } });
      const res: any = await service.verifyCredential(JWT, VCStatus.ISSUED);
      expect(res.checks[0]).toMatchObject({ status: 'OK', suspended: 'OK' });
    });

    it('REVOKED in the database still fails, whatever the suspension bit says', async () => {
      const { service } = buildVerify({});
      const res: any = await service.verifyCredential(JWT, VCStatus.REVOKED);
      expect(res.checks[0].status).toBe('FAILED');
    });

    it('verifying the credential itself (no stored state) still trusts the list', async () => {
      const { service } = buildVerify({ sus: { result: 'FAILED', reason: 'SUSPENDED' } });
      const res: any = await service.verifyCredential(JWT);
      expect(res.checks[0].status).toBe('FAILED');
    });

    it('with no status entry at all, SUSPENDED is a single FAILED/SUSPENDED detail', async () => {
      const { service, identity } = buildVerify({});
      identity.verifyJwt.mockResolvedValue({ verified: true, payload: { vc: {} } });
      const res: any = await service.verifyCredential(JWT, VCStatus.SUSPENDED);
      expect(res.checks[0].statusDetails).toEqual([{ purpose: 'suspension', result: 'FAILED', reason: 'SUSPENDED' }]);
      expect(res.verified).toBe(false);
    });
  });

  describe('SD-JWT: the IETF claim carries revocation only, so the suspension entry is checked alongside', () => {
    const URI = 'https://me.example/credentials/status-list/rev/token';
    beforeEach(() => (process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://me.example'));
    afterEach(() => delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL);

    it('checks the token list for revocation and the W3C suspension entry', async () => {
      const { service, identity, statusList } = buildVerify({ sus: { result: 'FAILED', reason: 'SUSPENDED' } });
      identity.verifySdJwt.mockResolvedValue({
        verified: true,
        claims: { iss: 'did:rcw:issuer', status: { status_list: { idx: 1, uri: URI } }, credentialStatus: BOTH },
      });
      const res: any = await service.verifyCredential(SDJWT);
      expect(statusList.checkBit).toHaveBeenCalledTimes(2); // not three: the W3C revocation entry is not checked twice
      expect(statusList.checkBit.mock.calls.map((c: any[]) => c[2])).toEqual(['revocation', 'suspension']);
      expect(res.checks[0]).toMatchObject({ status: 'FAILED', revoked: 'OK', suspended: 'NOK' });
    });
  });
});
