import { VCStatus } from '@prisma/client';
import { StatusListService } from './status-list.service';

// C2: the suspension side of the status list service. Revocation behaviour is
// covered in status-list.service.spec.ts.
const BITSTRING = 'BitstringStatusList';
const issuer = 'did:rcw:issuer-1';

const listRow = (purpose: string, encodedList = 'old') => ({
  id: 'sus-list',
  type: ['VerifiableCredential', 'BitstringStatusListCredential'],
  issuer,
  subject: { encodedList, id: 'sus-list#list', type: BITSTRING, statusPurpose: purpose },
  signed: { id: 'sus-list' },
});
const makeDecoded = (set: number[] = []) => {
  const bits = new Set(set);
  return {
    length: 64,
    bits,
    isRevoked: jest.fn((i: number) => bits.has(i)),
    setRevoked: jest.fn((i: number, v: boolean) => (v ? bits.add(i) : bits.delete(i))),
    encodeMultibase: jest.fn().mockResolvedValue('uNEW'),
    encode: jest.fn().mockResolvedValue('NEW'),
  };
};
const signVC = () => jest.fn().mockResolvedValue({ proof: { type: 'Ed25519Signature2020', proofValue: 'sig' } });

describe('StatusListService: lists per purpose', () => {
  const info = (over: any = {}) => ({
    issuer,
    purpose: 'suspension',
    latestRevocationListId: 'sus-1',
    lastCredentialIdx: 0,
    latestListFormat: BITSTRING,
    latestListLength: 131072,
    ...over,
  });
  const make = (lists: any[]) => {
    const findUnique = jest.fn();
    lists.forEach((l) => findUnique.mockResolvedValueOnce(l));
    findUnique.mockResolvedValue(lists[lists.length - 1]);
    const slot = jest.fn().mockResolvedValue({ count: 1 });
    const claim = jest.fn().mockResolvedValue({ count: 1 });
    const prisma: any = { revocationLists: { findUnique } };
    prisma.$transaction = jest.fn(async (fn: any) => fn({ revocationLists: { updateMany: slot }, statusListAllocations: { createMany: claim } }));
    const service = new StatusListService(prisma, {} as any, {} as any);
    const rotate = jest.fn().mockResolvedValue(undefined);
    (service as any).rotateList = rotate;
    return { service, findUnique, slot, claim, rotate };
  };

  it('allocates from the SUSPENSION head of the issuer, not the revocation one', async () => {
    const { service, findUnique, slot } = make([info()]);
    const r = await service.allocateIndex(issuer, 'suspension');
    expect(findUnique).toHaveBeenCalledWith({ where: { issuer_purpose: { issuer, purpose: 'suspension' } } });
    expect(slot.mock.calls[0][0].where).toMatchObject({ issuer, purpose: 'suspension', latestRevocationListId: 'sus-1' });
    expect(r.statusListCredential).toBe('sus-1');
  });

  it('the first suspension list of an issuer is created on first use, as a suspension list', async () => {
    const { service, rotate } = make([null, info()]);
    await service.allocateIndex(issuer, 'suspension');
    expect(rotate).toHaveBeenCalledWith(issuer, 'suspension', undefined);
  });

  it('revocation stays the default purpose', async () => {
    const { service, findUnique } = make([info({ purpose: 'revocation' })]);
    await service.allocateIndex(issuer);
    expect(findUnique).toHaveBeenCalledWith({ where: { issuer_purpose: { issuer, purpose: 'revocation' } } });
  });

  it('a revocation rotation and a suspension rotation for one issuer do not share a creation', async () => {
    const prisma: any = { revocationLists: { findUnique: jest.fn().mockResolvedValue(null) } };
    const service = new StatusListService(prisma, {} as any, {} as any);
    const create = jest.fn().mockResolvedValue(undefined);
    (service as any).createNewList = create;
    await Promise.all([(service as any).rotateList(issuer, 'revocation'), (service as any).rotateList(issuer, 'suspension')]);
    expect(create.mock.calls).toEqual([[issuer, 'revocation'], [issuer, 'suspension']]);
  });

  it('the entry names its purpose', () => {
    const service = new StatusListService({} as any, {} as any, {} as any);
    expect(service.buildCredentialStatus('sus-1', 9, 'suspension')).toMatchObject({
      type: 'BitstringStatusListEntry',
      statusPurpose: 'suspension',
      statusListIndex: '9',
    });
    expect(service.buildCredentialStatus('rev-1', 9).statusPurpose).toBe('revocation');
  });
});

describe('StatusListService.checkBit: suspension', () => {
  const make = (purpose: string, bit: boolean) => {
    const decoded = makeDecoded(bit ? [3] : []);
    const prisma: any = { verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(listRow(purpose)) } };
    return new StatusListService(prisma, { decodeList: jest.fn().mockResolvedValue({ ...decoded, length: 131072 }) } as any, {} as any);
  };

  it('a set bit in a suspension list is FAILED/SUSPENDED', async () => {
    expect(await make('suspension', true).checkBit('sus-list', 3, 'suspension')).toEqual({ result: 'FAILED', reason: 'SUSPENDED' });
  });
  it('a clear bit is OK', async () => {
    expect(await make('suspension', false).checkBit('sus-list', 3, 'suspension')).toEqual({ result: 'OK' });
  });
  it('a set bit in a revocation list is still FAILED/REVOKED', async () => {
    expect(await make('revocation', true).checkBit('sus-list', 3, 'revocation')).toEqual({ result: 'FAILED', reason: 'REVOKED' });
  });
  it('an entry cannot be answered from a list of another purpose: NOT_CHECKED, never OK', async () => {
    expect(await make('revocation', false).checkBit('sus-list', 3, 'suspension')).toEqual({
      result: 'NOT_CHECKED',
      reason: 'STATUS_VERIFICATION_ERROR',
    });
  });
});

describe('StatusListService.setSuspendedBatch: the only place a bit is turned off', () => {
  const make = (purpose: string, startBits: number[]) => {
    const decoded = makeDecoded(startBits);
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const sign = signVC();
    const prisma: any = { verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(listRow(purpose)), updateMany } };
    const service = new StatusListService(prisma, { decodeList: jest.fn().mockResolvedValue(decoded) } as any, { signVC: sign } as any);
    return { service, decoded, updateMany, sign };
  };

  it('suspends and reinstates in one re-sign', async () => {
    const { service, decoded, sign, updateMany } = make('suspension', [4]);
    await service.setSuspendedBatch('sus-list', [{ index: 9, value: true }, { index: 4, value: false }], issuer);
    expect([...decoded.bits]).toEqual([9]);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(updateMany.mock.calls[0][0].where).toEqual({ id: 'sus-list', subject: { path: ['encodedList'], equals: 'old' } }); // compare-and-swap
    expect(sign.mock.calls[0][0].credentialSubject.statusPurpose).toBe('suspension'); // the re-signed list keeps its purpose
  });

  it('already in the wanted state: nothing is re-signed or written', async () => {
    const { service, sign, updateMany } = make('suspension', [4]);
    await service.setSuspendedBatch('sus-list', [{ index: 4, value: true }, { index: 8, value: false }], issuer);
    expect(sign).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('refuses a REVOCATION list: a revocation bit is never turned off, or on, by this path', async () => {
    const { service, decoded, sign } = make('revocation', [4]);
    await expect(service.setSuspendedBatch('sus-list', [{ index: 4, value: false }], issuer)).rejects.toThrow('Error updating status list');
    expect(decoded.setRevoked).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();
  });

  it('the revocation path refuses to turn a bit off', async () => {
    const { service, decoded } = make('revocation', [4]);
    await expect((service as any).writeBits('sus-list', [{ index: 4, value: false }], issuer, 'revocation')).rejects.toThrow('never turned off');
    expect(decoded.setRevoked).not.toHaveBeenCalled();
  });

  it('setRevokedBatch cannot write into a suspension list', async () => {
    const { service, sign } = make('suspension', []);
    await expect(service.setRevokedBatch('sus-list', [1], issuer)).rejects.toThrow('Error updating status list');
    expect(sign).not.toHaveBeenCalled();
  });
});

describe('StatusListService.applyPendingSuspensions', () => {
  const make = (rows: any[], updateMany = jest.fn().mockResolvedValue({ count: 1 })) => {
    const prisma: any = { verifiableCredentials: { findMany: jest.fn().mockResolvedValue(rows), updateMany } };
    const service = new StatusListService(prisma, {} as any, {} as any);
    const write = jest.fn().mockResolvedValue(undefined);
    (service as any).setSuspendedBatch = write;
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, prisma, write, updateMany };
  };
  const row = (id: string, status: VCStatus, idx: number, list = 'sus-list') => ({
    id, issuer, status, suspensionListCredential: list, suspensionListIndex: idx,
  });
  afterEach(() => jest.restoreAllMocks());

  it('asks only for credentials that are SUSPENDED or ISSUED, pending, with a suspension position (a revoked one is not touched)', async () => {
    const { service, prisma } = make([]);
    await service.applyPendingSuspensions();
    expect(prisma.verifiableCredentials.findMany.mock.calls[0][0].where).toEqual({
      status: { in: ['SUSPENDED', 'ISSUED'] },
      suspensionListSynced: false,
      suspensionListIndex: { not: null },
      suspensionListCredential: { not: null },
    });
  });

  it('the bit written comes from the row\'s state now: SUSPENDED -> 1, ISSUED (reinstated) -> 0', async () => {
    const { service, write } = make([row('a', VCStatus.SUSPENDED, 3), row('b', VCStatus.ISSUED, 8)]);
    expect(await service.applyPendingSuspensions()).toBe(2);
    expect(write).toHaveBeenCalledWith('sus-list', [{ index: 3, value: true }, { index: 8, value: false }], issuer);
  });

  it('marks a row synced only if its state is still the one that was applied', async () => {
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
    const { service } = make([row('a', VCStatus.SUSPENDED, 3), row('b', VCStatus.SUSPENDED, 4)], updateMany);
    expect(await service.applyPendingSuspensions()).toBe(1); // b changed meanwhile: it stays pending
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'a', status: 'SUSPENDED' }, data: { suspensionListSynced: true } });
    expect(updateMany).toHaveBeenCalledWith({ where: { id: 'b', status: 'SUSPENDED' }, data: { suspensionListSynced: true } });
  });

  it('a failed list write leaves everything pending for the next run', async () => {
    const { service, write, updateMany } = make([row('a', VCStatus.SUSPENDED, 3)]);
    write.mockRejectedValue(new Error('identity down'));
    expect(await service.applyPendingSuspensions()).toBe(0);
    expect(updateMany).not.toHaveBeenCalled();
  });

  it('one list failing does not stop another', async () => {
    const { service, write } = make([row('a', VCStatus.SUSPENDED, 3, 'list-A'), row('b', VCStatus.SUSPENDED, 4, 'list-B')]);
    write.mockRejectedValueOnce(new Error('x')).mockResolvedValue(undefined);
    expect(await service.applyPendingSuspensions()).toBe(1);
  });

  it('rows are marked in id order (no deadlock between two workers)', async () => {
    const { service, updateMany } = make([row('z', VCStatus.SUSPENDED, 1), row('a', VCStatus.SUSPENDED, 2)]);
    await service.applyPendingSuspensions();
    expect(updateMany.mock.calls.map((c) => c[0].where.id)).toEqual(['a', 'z']);
  });
});

describe('StatusListService: the IETF token is for revocation lists only', () => {
  it('a suspension list has no token (it would read as revoked)', async () => {
    const prisma: any = { verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(listRow('suspension')) } };
    const service = new StatusListService(prisma, {} as any, {} as any);
    expect(await service.getStatusListToken('sus-list')).toBeNull();
  });
});

describe('StatusListService.pendingStats counts suspension changes too', () => {
  it('adds both kinds and reports the oldest of either', async () => {
    const old = new Date(Date.now() - 120000);
    const recent = new Date(Date.now() - 1000);
    const count = jest.fn().mockResolvedValueOnce(2).mockResolvedValueOnce(3);
    const findFirst = jest.fn().mockResolvedValueOnce({ updated_at: recent }).mockResolvedValueOnce({ updated_at: old });
    const service = new StatusListService({ verifiableCredentials: { count, findFirst } } as any, {} as any, {} as any);
    const stats = await service.pendingStats();
    expect(stats.count).toBe(5);
    expect(stats.oldestAgeMs).toBeGreaterThanOrEqual(119000);
  });
});

describe('StatusListService.reconcile: suspension lists (reversible, so the database wins both ways)', () => {
  const make = (setBits: number[], held: any[]) => {
    const decoded = { length: 64, isRevoked: (i: number) => setBits.includes(i) };
    const update = jest.fn().mockResolvedValue({});
    const prisma: any = {
      revocationLists: { findMany: jest.fn().mockResolvedValue([{ issuer, purpose: 'suspension', allRevocationLists: ['S'] }]) },
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({ subject: { encodedList: 'x' } }),
        findMany: jest.fn().mockResolvedValue(held),
        update,
      },
    };
    const service = new StatusListService(prisma, { decodeList: jest.fn().mockResolvedValue(decoded) } as any, {} as any);
    const apply = jest.fn().mockResolvedValue(1);
    (service as any).applyPendingSuspensions = apply;
    const revApply = jest.fn();
    (service as any).applyPendingRevocations = revApply;
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, update, apply, revApply, error, prisma };
  };
  const held = (id: string, status: VCStatus, idx: number) => ({ id, status, suspensionListIndex: idx });
  afterEach(() => jest.restoreAllMocks());

  it('suspended in the database but the bit is off: flagged and applied again', async () => {
    const { service, update, apply } = make([], [held('a', VCStatus.SUSPENDED, 2)]);
    const r = await service.reconcile();
    expect(update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { suspensionListSynced: false } });
    expect(apply).toHaveBeenCalledWith('S');
    expect(r.reapplied).toBe(1);
  });

  it('bit on for a credential that is not suspended (a reinstatement that never landed): flagged so it is cleared', async () => {
    const { service, update, apply } = make([2], [held('a', VCStatus.ISSUED, 2)]);
    await service.reconcile();
    expect(update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { suspensionListSynced: false } });
    expect(apply).toHaveBeenCalledWith('S');
  });

  it('a revoked credential is left alone whatever its suspension bit says', async () => {
    const { service, update, apply } = make([2], [held('a', VCStatus.REVOKED, 2), held('b', VCStatus.REVOKED, 3)]);
    expect(await service.reconcile()).toEqual({ lists: 1, reapplied: 0, unexplainedBits: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it('a bit for a position no credential holds is reported, not changed', async () => {
    const { service, update, error } = make([2, 9], [held('a', VCStatus.SUSPENDED, 2)]);
    const r = await service.reconcile();
    expect(r.unexplainedBits).toBe(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('STATUS_RECONCILE_ALERT list S: 1 bit(s)'));
    expect(update).not.toHaveBeenCalled();
  });

  it('a list that agrees with the database changes nothing', async () => {
    const { service, update, apply, revApply } = make([2], [held('a', VCStatus.SUSPENDED, 2), held('b', VCStatus.ISSUED, 5)]);
    expect(await service.reconcile()).toEqual({ lists: 1, reapplied: 0, unexplainedBits: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(revApply).not.toHaveBeenCalled(); // the revocation path is not involved
  });
});
