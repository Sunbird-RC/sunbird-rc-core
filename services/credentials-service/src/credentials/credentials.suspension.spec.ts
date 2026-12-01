import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { VCStatus } from '@prisma/client';
import { CredentialsService } from './credentials.service';

// C2: suspend / reinstate / revoke and how verification reports them.
// Every dependency is mocked; no database or other service is needed.
const services: CredentialsService[] = [];
afterAll(async () => {
  await Promise.all(services.map((s) => s.init()));
});

const WHO = { actor: 'registrar@issuer', reason: 'under investigation' };

const buildState = (row: any = {}) => {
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
    [{}, 'actor and reason are required'],
    [{ actor: 'a' }, 'actor and reason are required'],
    [{ reason: 'r' }, 'actor and reason are required'],
    [{ actor: '  ', reason: 'r' }, 'actor and reason are required'],
    [{ actor: 5, reason: 'r' }, 'actor and reason are required'],
  ])('who and why are required: %j is a 400 and nothing is read or written', async (body: any, message) => {
    const { service, prisma } = buildState();
    await expect(service.suspendCredential('c1', body)).rejects.toThrow(BadRequestException);
    await expect(service.suspendCredential('c1', body)).rejects.toThrow(message);
    expect(prisma.verifiableCredentials.findUnique).not.toHaveBeenCalled();
  });
});

describe('suspend: reason length', () => {
  it('a reason over 1000 characters is a 400', async () => {
    const { service } = buildState();
    await expect(service.suspendCredential('c1', { actor: 'a', reason: 'x'.repeat(1001) })).rejects.toThrow(BadRequestException);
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
    expect(spy).toHaveBeenCalledWith('c1', WHO.actor, WHO.reason);
    expect(res).toMatchObject({ id: 'c1', status: 'REVOKED', previousStatus: 'SUSPENDED', action: 'REVOKE', ...WHO });
  });
});

describe('CredentialsService.getStatusHistory', () => {
  it('lists the events oldest first', async () => {
    const { service, prisma } = buildState();
    prisma.credentialStatusEvents.findMany.mockResolvedValue([{ action: 'SUSPEND' }]);
    await expect(service.getStatusHistory('c1')).resolves.toEqual([{ action: 'SUSPEND' }]);
    expect(prisma.credentialStatusEvents.findMany).toHaveBeenCalledWith({
      where: { credentialId: 'c1' },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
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
