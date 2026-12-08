import { inflateSync } from 'zlib';
import { RevocationListImpl } from '../../revocation-list/revocation-list.impl';
import { StatusListService, parseStatusListTtl } from './status-list.service';

const BITSTRING = 'BitstringStatusList';

describe('StatusListService — allocateIndex (random, reserved, one transaction)', () => {
  const issuer = 'did:rcw:issuer-1';
  const info = (over: any = {}) => ({
    issuer,
    latestRevocationListId: 'list-1',
    lastCredentialIdx: 0,
    latestListFormat: BITSTRING,
    latestListLength: 131072,
    ...over,
  });

  // The counter update and the claim are only reachable through the transaction
  // object: the top-level prisma double has neither, so using it would throw.
  const make = (lists: any[], claim: jest.Mock = jest.fn().mockResolvedValue({ count: 1 }), slot = jest.fn().mockResolvedValue({ count: 1 })) => {
    const findUnique = jest.fn();
    lists.forEach((l) => findUnique.mockResolvedValueOnce(l));
    findUnique.mockResolvedValue(lists[lists.length - 1]);
    const prisma: any = { revocationLists: { findUnique } };
    prisma.$transaction = jest.fn(async (fn: any) =>
      fn({ revocationLists: { updateMany: slot }, statusListAllocations: { createMany: claim } })
    );
    const service = new StatusListService(prisma, {} as any, {} as any);
    const rotate = jest.fn().mockResolvedValue(undefined);
    (service as any).rotateList = rotate;
    return { service, prisma, claim, slot, rotate };
  };

  it('takes a slot, then claims a random index inside the list, in one transaction', async () => {
    const { service, claim, slot, prisma } = make([info()]);
    const { statusListCredential, index } = await service.allocateIndex(issuer);
    expect(statusListCredential).toBe('list-1');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBeLessThan(131072);
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(slot).toHaveBeenCalledWith({
      where: { issuer, purpose: 'revocation', latestRevocationListId: 'list-1', lastCredentialIdx: { lt: 65536 } }, // 50% of 131072
      data: { lastCredentialIdx: { increment: 1 } },
    });
    expect(claim).toHaveBeenCalledWith({ data: [{ listId: 'list-1', idx: index }], skipDuplicates: true });
  });

  it('indexes are not sequential: 200 allocations are not 0,1,2,...', async () => {
    const { service } = make([info()]);
    const got: number[] = [];
    for (let i = 0; i < 200; i++) got.push((await service.allocateIndex(issuer)).index);
    expect(got).not.toEqual(got.map((_, i) => i));
    expect(new Set(got).size).toBeGreaterThan(190); // spread over 131072 positions
  });

  it('picks again when the random index is already taken', async () => {
    const claim = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    const { service } = make([info()], claim);
    await service.allocateIndex(issuer);
    expect(claim).toHaveBeenCalledTimes(3);
    const picked = claim.mock.calls.map((c) => c[0].data[0].idx);
    expect(new Set(picked).size).toBeGreaterThan(1);
  });

  it('if no free index can be claimed the transaction fails (so the counter increase is rolled back)', async () => {
    const { service, prisma } = make([info()], jest.fn().mockResolvedValue({ count: 0 }));
    await expect(service.allocateIndex(issuer)).rejects.toThrow('Could not reserve a status list index');
    // the error propagates out of the transaction callback, which is what makes the database roll back
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('a failure while claiming does not leave a counter increase behind (nothing outside the transaction ran)', async () => {
    const slot = jest.fn().mockResolvedValue({ count: 1 });
    const { service, prisma } = make([info()], jest.fn().mockRejectedValue(new Error('db down')), slot);
    await expect(service.allocateIndex(issuer)).rejects.toThrow('db down');
    expect(prisma.revocationLists.updateMany).toBeUndefined(); // no top-level counter write exists to leak
  });

  it('starts a new list when the current one is at its fill limit, then allocates from it', async () => {
    const slot = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValue({ count: 1 });
    const { service, rotate } = make([info({ lastCredentialIdx: 65536 }), info({ latestRevocationListId: 'list-2' })], undefined, slot);
    const result = await service.allocateIndex(issuer);
    expect(rotate).toHaveBeenCalledWith(issuer, 'revocation', 'list-1');
    expect(result.statusListCredential).toBe('list-2');
  });

  it('never allocates from a legacy RevocationList2020 list: starts a new Bitstring list', async () => {
    const { service, rotate, slot } = make([
      info({ latestListFormat: 'RevocationList2020', latestListLength: 100000 }),
      info({ latestRevocationListId: 'new-list' }),
    ]);
    const result = await service.allocateIndex(issuer);
    expect(rotate).toHaveBeenCalledWith(issuer, 'revocation', 'list-1');
    expect(result.statusListCredential).toBe('new-list');
    expect(slot).toHaveBeenCalledTimes(1); // only for the new list
  });

  it('creates the first list for an issuer that has none', async () => {
    const { service, rotate } = make([null, info()]);
    await service.allocateIndex(issuer);
    expect(rotate).toHaveBeenCalledWith(issuer, 'revocation', undefined);
  });

  it('respects the length stored with the list (not the current env default)', async () => {
    const { service, claim } = make([info({ latestListLength: 100000 })]);
    for (let i = 0; i < 50; i++) await service.allocateIndex(issuer);
    expect(claim.mock.calls.every((c) => c[0].data[0].idx < 100000)).toBe(true);
  });
});

describe('StatusListService — rotateList', () => {
  const make = (lists: any[]) => {
    const findUnique = jest.fn();
    lists.forEach((l) => findUnique.mockResolvedValueOnce(l));
    findUnique.mockResolvedValue(lists[lists.length - 1]);
    const service = new StatusListService({ revocationLists: { findUnique } } as any, {} as any, {} as any);
    const create = jest.fn().mockResolvedValue(undefined);
    (service as any).createNewList = create;
    return { service, create };
  };

  it('creates a list when the observed one is still current', async () => {
    const { service, create } = make([{ latestRevocationListId: 'list-1' }]);
    await (service as any).rotateList('i', 'revocation', 'list-1');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('does not create another when someone already rotated', async () => {
    const { service, create } = make([{ latestRevocationListId: 'list-2' }]);
    await (service as any).rotateList('i', 'revocation', 'list-1');
    expect(create).not.toHaveBeenCalled();
  });

  it('concurrent callers in one process share a single creation', async () => {
    const { service, create } = make([null]);
    let release: () => void;
    create.mockImplementation(() => new Promise<void>((r) => (release = r)));
    const calls = Promise.all([1, 2, 3, 4, 5].map(() => (service as any).rotateList('i', 'revocation', undefined)));
    await new Promise((r) => setImmediate(r));
    release();
    await calls;
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('losing the first-ever creation race is fine (winner exists)', async () => {
    const { service, create } = make([null, { latestRevocationListId: 'winner' }]);
    create.mockRejectedValue(new Error('unique violation'));
    await expect((service as any).rotateList('i', 'revocation', undefined)).resolves.toBeUndefined();
  });

  it('a real failure to create the first list is surfaced', async () => {
    const { service, create } = make([null, null]);
    create.mockRejectedValue(new Error('db down'));
    await expect((service as any).rotateList('i', 'revocation', undefined)).rejects.toThrow('db down');
  });
});

describe('StatusListService — buildCredentialStatus / list references', () => {
  afterEach(() => delete process.env.STATUS_LIST_BASE_URL);
  const service = () => new StatusListService({} as any, {} as any, {} as any);

  it('builds a BitstringStatusListEntry with a purpose, pointing at a URL when a base URL is set', () => {
    process.env.STATUS_LIST_BASE_URL = 'https://issuer.example/credentials/status-list/';
    expect(service().buildCredentialStatus('did:rcw:list-1', 4172)).toEqual({
      id: 'https://issuer.example/credentials/status-list/did%3Arcw%3Alist-1#4172',
      type: 'BitstringStatusListEntry',
      statusPurpose: 'revocation',
      statusListIndex: '4172',
      statusListCredential: 'https://issuer.example/credentials/status-list/did%3Arcw%3Alist-1',
    });
  });

  it('falls back to the list id when no base URL is configured (local verification only)', () => {
    const r = service().buildCredentialStatus('list-1', 0);
    expect(r.statusListCredential).toBe('list-1');
    expect(r.statusListIndex).toBe('0');
    expect(r.id).toBe('list-1#0');
  });

  it('localListId inverts publicRef, keeps legacy ids, and refuses other hosts', () => {
    process.env.STATUS_LIST_BASE_URL = 'https://issuer.example/credentials/status-list';
    const s = service();
    expect(s.localListId(s.publicRef('did:rcw:abc'))).toBe('did:rcw:abc');
    expect(s.localListId('did:rcw:legacy-list')).toBe('did:rcw:legacy-list');
    expect(s.localListId('https://other.example/status-list/x')).toBeNull();
  });
});

describe('StatusListService — checkBit', () => {
  const makeService = (prisma: any, rl: any) =>
    new StatusListService(prisma, rl, {} as any);
  const prismaWithList = (subject: any) => ({
    verifiableCredentials: {
      findUnique: jest.fn().mockResolvedValue(subject === null ? null : { subject }),
    },
  });
  const listOf = (revoked: boolean, length = 100) => ({
    decodeList: jest.fn().mockResolvedValue({
      isRevoked: jest.fn().mockReturnValue(revoked),
      length,
    }),
  });

  it('FAILED/REVOKED when the bit is set', async () => {
    const service = makeService(prismaWithList({ encodedList: 'x' }), listOf(true));
    expect(await service.checkBit('list-1', 5)).toEqual({ result: 'FAILED', reason: 'REVOKED' });
  });

  it('OK when the bit is not set', async () => {
    const service = makeService(prismaWithList({ encodedList: 'x' }), listOf(false));
    expect(await service.checkBit('list-1', 5)).toEqual({ result: 'OK' });
  });

  it('NOT_CHECKED/STATUS_RETRIEVAL_ERROR when list VC not found (never "not revoked")', async () => {
    const service = makeService(prismaWithList(null), {} as any);
    expect(await service.checkBit('nonexistent', 0)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'STATUS_RETRIEVAL_ERROR',
    });
  });

  it('NOT_CHECKED/MALFORMED_VALUE_ERROR when encodedList missing', async () => {
    const service = makeService(prismaWithList({}), {} as any);
    expect(await service.checkBit('list-1', 0)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'MALFORMED_VALUE_ERROR',
    });
  });

  it('NOT_CHECKED/MALFORMED_VALUE_ERROR on decode error', async () => {
    const rl = { decodeList: jest.fn().mockRejectedValue(new Error('bad')) };
    const service = makeService(prismaWithList({ encodedList: 'bad' }), rl);
    expect(await service.checkBit('list-1', 0)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'MALFORMED_VALUE_ERROR',
    });
  });

  it('NOT_CHECKED/STATUS_VERIFICATION_ERROR when the list is not published for the entry purpose', async () => {
    const service = makeService(prismaWithList({ encodedList: 'x', statusPurpose: 'suspension' }), listOf(false));
    expect(await service.checkBit('list-1', 5, 'revocation')).toEqual({
      result: 'NOT_CHECKED',
      reason: 'STATUS_VERIFICATION_ERROR',
    });
  });

  it('a list with several purposes serves any of them; a legacy list (no purpose) is a revocation list', async () => {
    const multi = makeService(prismaWithList({ encodedList: 'x', statusPurpose: ['revocation', 'suspension'] }), listOf(false));
    expect((await multi.checkBit('l', 1, 'suspension')).result).toBe('OK');
    const legacy = makeService(prismaWithList({ encodedList: 'x' }), listOf(false));
    expect((await legacy.checkBit('l', 1)).result).toBe('OK');
  });

  it.each([100, -1])('NOT_CHECKED/RANGE_ERROR for index %i in a 100-bit list', async (idx) => {
    const service = makeService(prismaWithList({ encodedList: 'x' }), listOf(false, 100));
    expect(await service.checkBit('list-1', idx)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'RANGE_ERROR',
    });
  });
});

describe('StatusListService — setRevoked', () => {
  const listRow = (encodedList: string) => ({
    id: 'list-1',
    subject: { encodedList, id: 'list-1', type: 'RevocationList2020' },
    signed: { id: 'list-1' },
  });
  const makeList = () => ({
    isRevoked: jest.fn().mockReturnValue(false),
    setRevoked: jest.fn(),
    encode: jest.fn().mockResolvedValue('updated-encoded'),
  });
  const signVC = () =>
    jest.fn().mockResolvedValue({ proof: { type: 'Ed25519Signature2020', proofValue: 'sig' } });

  it('flips the bit, re-signs, and updates the DB with a compare-and-swap on the old list', async () => {
    const mockList = makeList();
    const rl = { decodeList: jest.fn().mockResolvedValue(mockList) };
    const sign = signVC();
    const updateMany = jest.fn().mockResolvedValue({ count: 1 });
    const prisma = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue(listRow('old-encoded')),
        updateMany,
      },
    };
    const service = new StatusListService(prisma as any, rl as any, { signVC: sign } as any);

    await service.setRevoked('list-1', 5, 'did:rcw:issuer');

    expect(mockList.setRevoked).toHaveBeenCalledWith(5, true);
    expect(sign).toHaveBeenCalledTimes(1);
    expect(updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'list-1', subject: { path: ['encodedList'], equals: 'old-encoded' } },
        data: expect.objectContaining({ subject: expect.any(Object), proof: expect.any(Object) }),
      })
    );
  });

  it('a concurrent writer is not overwritten: CAS miss re-reads the list and retries', async () => {
    const lists = [makeList(), makeList()];
    const rl = { decodeList: jest.fn().mockResolvedValueOnce(lists[0]).mockResolvedValueOnce(lists[1]) };
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce(listRow('v1'))
      .mockResolvedValueOnce(listRow('v2-written-by-someone-else'));
    const updateMany = jest.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    const prisma = { verifiableCredentials: { findUnique, updateMany } };
    const service = new StatusListService(prisma as any, rl as any, { signVC: signVC() } as any);

    await service.setRevoked('list-1', 5, 'did:rcw:issuer');

    expect(findUnique).toHaveBeenCalledTimes(2);
    expect(rl.decodeList).toHaveBeenNthCalledWith(2, { encodedList: 'v2-written-by-someone-else' });
    expect(updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: 'list-1', subject: { path: ['encodedList'], equals: 'v2-written-by-someone-else' } },
      })
    );
  });

  it('gives up with an error (not a silent loss) after repeated conflicts', async () => {
    const rl = { decodeList: jest.fn().mockImplementation(async () => makeList()) };
    const updateMany = jest.fn().mockResolvedValue({ count: 0 });
    const prisma = {
      verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(listRow('v1')), updateMany },
    };
    const service = new StatusListService(prisma as any, rl as any, { signVC: signVC() } as any);
    await expect(service.setRevoked('list-1', 5, 'did:rcw:issuer')).rejects.toThrow('Error updating status list');
    expect(updateMany).toHaveBeenCalledTimes(5);
  });

  it('setRevokedBatch sets every bit with a single re-sign', async () => {
    const mockList = makeList();
    const rl = { decodeList: jest.fn().mockResolvedValue(mockList) };
    const sign = signVC();
    const prisma = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue(listRow('old')),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new StatusListService(prisma as any, rl as any, { signVC: sign } as any);
    await service.setRevokedBatch('list-1', [1, 2, 3], 'did:rcw:issuer');
    expect(mockList.setRevoked.mock.calls.map((c) => c[0])).toEqual([1, 2, 3]);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('throws when list VC not found', async () => {
    const prisma = {
      verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    await expect(service.setRevoked('nonexistent', 0, 'did:rcw:issuer')).rejects.toThrow();
  });
});

describe('StatusListService — applyPendingRevocations', () => {
  const pendingRows = [
    { id: 'c1', issuer: 'did:i', statusListCredential: 'list-A', statusListIndex: 1 },
    { id: 'c2', issuer: 'did:i', statusListCredential: 'list-A', statusListIndex: 9 },
    { id: 'c3', issuer: 'did:i', statusListCredential: 'list-B', statusListIndex: 4 },
  ];
  const make = (setRevokedBatch: jest.Mock) => {
    const prisma = {
      verifiableCredentials: {
        findMany: jest.fn().mockResolvedValue(pendingRows),
        update: jest.fn().mockResolvedValue({}),
      },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    (service as any).setRevokedBatch = setRevokedBatch;
    return { service, prisma };
  };

  it('applies one batch per list and marks only those credentials synced', async () => {
    const batch = jest.fn().mockResolvedValue(undefined);
    const { service, prisma } = make(batch);
    expect(await service.applyPendingRevocations()).toBe(3);
    expect(batch).toHaveBeenCalledWith('list-A', [1, 9], 'did:i');
    expect(batch).toHaveBeenCalledWith('list-B', [4], 'did:i');
    const marked = prisma.verifiableCredentials.update.mock.calls.map((c) => c[0]);
    expect(marked).toEqual([
      { where: { id: 'c1' }, data: { statusListSynced: true } },
      { where: { id: 'c2' }, data: { statusListSynced: true } },
      { where: { id: 'c3' }, data: { statusListSynced: true } },
    ]);
  });

  it('a failing list stays pending (not marked synced) and does not block other lists', async () => {
    const batch = jest.fn().mockRejectedValueOnce(new Error('sign failed')).mockResolvedValueOnce(undefined);
    const { service, prisma } = make(batch);
    expect(await service.applyPendingRevocations()).toBe(1);
    const synced = prisma.verifiableCredentials.update.mock.calls.map((c) => c[0].where.id);
    expect(synced).toEqual(['c3']);
  });

  it('queries only REVOKED, unsynced credentials that have a list entry', async () => {
    const { service, prisma } = make(jest.fn());
    await service.applyPendingRevocations('list-A');
    expect(prisma.verifiableCredentials.findMany.mock.calls[0][0].where).toEqual({
      status: 'REVOKED',
      statusListSynced: false,
      statusListIndex: { not: null },
      statusListCredential: 'list-A',
    });
  });
});

describe('StatusListService — getStatusListCredential', () => {
  it('returns signed credential when found', async () => {
    const prisma = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({ type: ['VerifiableCredential', 'RevocationList2020Credential'], signed: { id: 'list-1', proof: {} } }),
      },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    const result = await service.getStatusListCredential('list-1');
    expect(result).toEqual({ id: 'list-1', proof: {} });
  });

  it('returns null for a credential that is not a status list', async () => {
    const prisma = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({
          type: ['VerifiableCredential', 'ProofOfAge'],
          signed: { id: 'cred-1', credentialSubject: { name: 'private' } },
        }),
      },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    expect(await service.getStatusListCredential('cred-1')).toBeNull();
  });

  it('returns null when not found', async () => {
    const prisma = {
      verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    expect(await service.getStatusListCredential('nonexistent')).toBeNull();
  });
});

describe('StatusListService — getStatusListToken (issue → revoke → fetch token)', () => {
  const issuer = 'did:rcw:issuer-1';
  const listId = 'did:rcw:list-1';

  // IETF reading of a 2-bit status list: entry `idx` is the 2 bits at bit
  // `idx * 2`, LSB-first, of the DEFLATE-inflated `lst` (0 valid, 1 invalid, 2 suspended).
  const ietfBitAt = (lst: string, idx: number): number => {
    const bytes = inflateSync(Buffer.from(lst, 'base64url'));
    return (bytes[(idx * 2) >> 3] >> ((idx * 2) & 7)) & 3;
  };
  const payloadOf = (token: string) =>
    JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString());

  const makeService = async () => {
    const rl = new RevocationListImpl();
    // The list row as persisted when the list was created: bitstring with
    // nothing revoked yet.
    const fresh = rl.createList({ length: 16 });
    const row: any = {
      id: listId,
      issuer,
      type: ['VerifiableCredential', 'BitstringStatusListCredential'],
      subject: {
        id: listId,
        type: 'BitstringStatusList',
        encodedList: await fresh.encodeMultibase(),
      },
      signed: { id: listId },
    };
    const tx: any = {
      revocationLists: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      statusListAllocations: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
    };
    const prisma: any = {
      $transaction: jest.fn(async (fn: any) => fn(tx)),
      revocationLists: {
        findUnique: jest.fn().mockResolvedValue({
          issuer,
          lastCredentialIdx: 5,
          latestRevocationListId: listId,
          latestListFormat: 'BitstringStatusList',
          latestListLength: 16,
        }),
      },
      verifiableCredentials: {
        findMany: jest.fn().mockResolvedValue([]),
        findUnique: jest.fn(async ({ where }: any) =>
          where.id === listId ? row : null
        ),
        updateMany: jest.fn(async ({ data }: any) => {
          row.subject = data.subject;
          row.proof = data.proof;
          row.signed = data.signed;
          return { count: 1 };
        }),
      },
    };
    const signJwt = jest.fn(
      async (_did: any, payload: any) =>
        `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`
    );
    const identity: any = {
      signJwt,
      signVC: jest
        .fn()
        .mockResolvedValue({
          proof: { type: 'Ed25519Signature2020', proofValue: 'zProof' },
        }),
    };
    const service = new StatusListService(prisma, rl, identity);
    return { service, signJwt };
  };

  beforeAll(() => {
    process.env.CREDENTIAL_SERVICE_BASE_URL = 'https://credentials.example.com';
  });
  afterAll(() => {
    delete process.env.CREDENTIAL_SERVICE_BASE_URL;
  });

  it('serves a token whose bit idx is set only after the credential is revoked', async () => {
    const { service, signJwt } = await makeService();

    // Issue: allocate a (random) index and build the credential's status entry.
    const allocation = await service.allocateIndex(issuer);
    expect(allocation.statusListCredential).toBe(listId);
    const idx = allocation.index;
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(idx).toBeLessThan(16);
    const status = service.buildCredentialStatus(
      allocation.statusListCredential,
      allocation.index
    );
    expect(status.statusListIndex).toBe(String(idx));

    // Fetch the token before revocation: bit idx is clear.
    const before = await service.getStatusListToken(listId);
    expect(before).not.toBeNull();
    expect(ietfBitAt(payloadOf(before.token).status_list.lst, idx)).toBe(0);

    // Revoke the credential.
    await service.setRevoked(listId, allocation.index, issuer);

    // Fetch again — the list changed, so the token is rebuilt and bit idx is set.
    const after = await service.getStatusListToken(listId);
    const payload = payloadOf(after.token);
    expect(payload.status_list.bits).toBe(2);
    expect(ietfBitAt(payload.status_list.lst, idx)).toBe(1);
    expect(ietfBitAt(payload.status_list.lst, (idx + 1) % 16)).toBe(0);
    expect(ietfBitAt(payload.status_list.lst, (idx + 15) % 16)).toBe(0);

    // Token claims per the maintainer's spec.
    expect(payload.iss).toBe(issuer);
    expect(payload.sub).toBe(
      `https://credentials.example.com/credentials/status-list/${encodeURIComponent(listId)}/token`
    );
    expect(payload.ttl).toBe(300);
    expect(payload.exp - payload.iat).toBe(24 * 60 * 60);
    expect(after.ttl).toBe(300);
    expect(signJwt).toHaveBeenCalledWith(issuer, expect.any(Object), {
      typ: 'statuslist+jwt',
    });
  });

  it('uses CREDENTIAL_SERVICE_PUBLIC_URL for the token sub when set', async () => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL =
      'https://public.example.com';
    try {
      const { service } = await makeService();
      const result = await service.getStatusListToken(listId);
      expect(result).not.toBeNull();
      // sub must match the status.status_list.uri in issued credentials:
      // the public URL, not the base URL configured for this suite.
      expect(payloadOf(result.token).sub).toBe(
        `https://public.example.com/credentials/status-list/${encodeURIComponent(listId)}/token`
      );
    } finally {
      delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
    }
  });

  it('returns null for an unknown status list', async () => {
    const { service } = await makeService();
    expect(await service.getStatusListToken('did:rcw:unknown')).toBeNull();
  });

  it('does not sign a token for a row that is not a status list', async () => {
    const { service, signJwt } = await makeService();
    const prisma: any = (service as any).prisma;
    prisma.verifiableCredentials.findUnique.mockResolvedValue({
      id: 'cred-1',
      issuer,
      type: ['VerifiableCredential', 'ProofOfAge'],
      subject: { encodedList: 'looks-like-a-list' },
    });
    expect(await service.getStatusListToken('cred-1')).toBeNull();
    expect(signJwt).not.toHaveBeenCalled();
  });
});

describe('parseStatusListTtl', () => {
  it.each([
    [undefined, 300],
    ['', 300],
    ['abc', 300],
    ['-5', 300],
    ['1.5', 300],
    ['0', 0],
    ['60', 60],
  ])('%p -> %p', (raw, expected) => {
    expect(parseStatusListTtl(raw as string | undefined)).toBe(expected);
  });
});

describe('StatusListService — checkBit: the list itself is verified and must be long enough', () => {
  const bitstringList = (over: any = {}) => ({
    type: ['VerifiableCredential', 'BitstringStatusListCredential'],
    signed: { id: 'list-1' },
    subject: { encodedList: 'x', statusPurpose: 'revocation' },
    ...over,
  });
  const make = (listVc: any, length = 131072, revoked = false) =>
    new StatusListService(
      { verifiableCredentials: { findUnique: jest.fn().mockResolvedValue(listVc) } } as any,
      { decodeList: jest.fn().mockResolvedValue({ isRevoked: jest.fn().mockReturnValue(revoked), length }) } as any,
      {} as any
    );

  it('hands the signed list to the verifier and uses the reason it returns', async () => {
    const verify = jest.fn().mockResolvedValue('STATUS_VERIFICATION_ERROR');
    const result = await make(bitstringList()).checkBit('list-1', 5, 'revocation', verify);
    expect(verify).toHaveBeenCalledWith({ id: 'list-1' });
    expect(result).toEqual({ result: 'NOT_CHECKED', reason: 'STATUS_VERIFICATION_ERROR' });
  });

  it('a verifier that throws makes the result NOT_CHECKED/STATUS_VERIFICATION_ERROR, never OK', async () => {
    const verify = jest.fn().mockRejectedValue(new Error('identity down'));
    expect(await make(bitstringList()).checkBit('list-1', 5, 'revocation', verify)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'STATUS_VERIFICATION_ERROR',
    });
  });

  it('bits are only read once the list has been verified', async () => {
    const service = make(bitstringList(), 131072, true);
    expect(await service.checkBit('list-1', 5, 'revocation', async () => null)).toEqual({ result: 'FAILED', reason: 'REVOKED' });
  });

  it('a Bitstring list shorter than the minimum is STATUS_LIST_LENGTH_ERROR', async () => {
    expect(await make(bitstringList(), 1000).checkBit('list-1', 5)).toEqual({
      result: 'NOT_CHECKED',
      reason: 'STATUS_LIST_LENGTH_ERROR',
    });
  });

  it('the minimum is configurable (STATUS_LIST_MIN_LENGTH)', async () => {
    process.env.STATUS_LIST_MIN_LENGTH = '500';
    try {
      expect((await make(bitstringList(), 1000).checkBit('list-1', 5)).result).toBe('OK');
    } finally {
      delete process.env.STATUS_LIST_MIN_LENGTH;
    }
  });

  it('a legacy RevocationList2020 list of 100,000 bits is exempt from the minimum', async () => {
    const legacy = bitstringList({ type: ['VerifiableCredential', 'RevocationList2020Credential'] });
    expect((await make(legacy, 100000).checkBit('list-1', 5)).result).toBe('OK');
  });

  it('a database error while fetching the list is STATUS_RETRIEVAL_ERROR (not "malformed")', async () => {
    const service = new StatusListService(
      { verifiableCredentials: { findUnique: jest.fn().mockRejectedValue(new Error('db down')) } } as any,
      {} as any,
      {} as any
    );
    expect(await service.checkBit('list-1', 5)).toEqual({ result: 'NOT_CHECKED', reason: 'STATUS_RETRIEVAL_ERROR' });
  });
});

describe('StatusListService — revocation is permanent', () => {
  it('only ever sets bits: setRevoked is never called with false, including from the batch path', async () => {
    const setRevoked = jest.fn();
    const list = { isRevoked: jest.fn().mockReturnValue(false), setRevoked, encode: jest.fn().mockResolvedValue('e') };
    const prisma = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({ id: 'l', type: ['x'], subject: { encodedList: 'old' }, signed: { id: 'l' } }),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    };
    const service = new StatusListService(prisma as any, { decodeList: jest.fn().mockResolvedValue(list) } as any, {
      signVC: jest.fn().mockResolvedValue({ proof: {} }),
    } as any);
    await service.setRevokedBatch('l', [1, 2, 3], 'did:i');
    expect(setRevoked.mock.calls.every(([, value]) => value === true)).toBe(true);
    expect(setRevoked).toHaveBeenCalledTimes(3);
  });
});

describe('StatusListService — published list and IETF token', () => {
  afterEach(() => {
    delete process.env.STATUS_LIST_TTL;
    delete process.env.CREDENTIAL_SERVICE_PUBLIC_URL;
  });
  const row = { id: 'did:rcw:list-1', type: ['VerifiableCredential', 'BitstringStatusListCredential'], issuer: 'did:rcw:issuer', subject: { encodedList: 'ENC1' }, signed: { id: 'did:rcw:list-1' } };
  const make = (listRow: any = row) => {
    const signJwt = jest.fn().mockResolvedValue('header.payload.sig');
    const decoded = { encodeStatusList2Bit: jest.fn().mockReturnValue('LST') };
    const findUnique = jest.fn().mockResolvedValue(listRow);
    const service = new StatusListService(
      { verifiableCredentials: { findUnique, findMany: jest.fn().mockResolvedValue([]) } } as any,
      { decodeList: jest.fn().mockResolvedValue(decoded) } as any,
      { signJwt } as any
    );
    return { service, signJwt, findUnique, decoded };
  };

  it('the W3C list comes with an ETag that changes when the list changes, and the ttl in seconds', async () => {
    const { service, findUnique } = make();
    const first = await service.getStatusListCredentialWithMeta('did:rcw:list-1');
    expect(first.ttlSeconds).toBe(300);
    expect(first.etag).toMatch(/^"[0-9a-f]{32}"$/);
    findUnique.mockResolvedValue({ ...row, subject: { encodedList: 'ENC2' } });
    const second = await service.getStatusListCredentialWithMeta('did:rcw:list-1');
    expect(second.etag).not.toBe(first.etag);
    findUnique.mockResolvedValue(null);
    expect(await service.getStatusListCredentialWithMeta('nope')).toBeNull();
  });

  it('the token is a statuslist+jwt with the claims the IETF draft requires', async () => {
    process.env.STATUS_LIST_TTL = '120';
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
    const { service, signJwt } = make();
    const before = Math.floor(Date.now() / 1000);
    const out = await service.getStatusListToken('did:rcw:list-1');
    expect(out.token).toBe('header.payload.sig');
    expect(out.ttl).toBe(120);
    const [did, payload, header] = signJwt.mock.calls[0];
    expect(did).toBe('did:rcw:issuer');
    expect(header).toEqual({ typ: 'statuslist+jwt' });
    expect(payload).toMatchObject({
      iss: 'did:rcw:issuer',
      sub: 'https://issuer.example/credentials/status-list/did%3Arcw%3Alist-1/token', // = the uri in the credential
      ttl: 120, // seconds
      status_list: { bits: 2, lst: 'LST' },
    });
    expect(payload.iat).toBeGreaterThanOrEqual(before);
    expect(payload.exp).toBe(payload.iat + 24 * 60 * 60);
  });

  it('a signed token is reused while the list is unchanged, and re-signed as soon as it changes', async () => {
    process.env.CREDENTIAL_SERVICE_PUBLIC_URL = 'https://issuer.example';
    const { service, signJwt, findUnique } = make();
    await service.getStatusListToken('did:rcw:list-1');
    await service.getStatusListToken('did:rcw:list-1');
    expect(signJwt).toHaveBeenCalledTimes(1); // verifier traffic does not cost a signature each
    findUnique.mockResolvedValue({ ...row, subject: { encodedList: 'ENC2' } });
    await service.getStatusListToken('did:rcw:list-1');
    expect(signJwt).toHaveBeenCalledTimes(2); // a revocation shows up at once
  });

  it('unknown list or empty list gives null', async () => {
    expect(await make(null).service.getStatusListToken('x')).toBeNull();
    expect(await make({ ...row, subject: {} }).service.getStatusListToken('x')).toBeNull();
  });

  it('new Bitstring lists publish a ttl in milliseconds, as the W3C spec defines it', async () => {
    process.env.STATUS_LIST_TTL = '90';
    const service = new StatusListService({} as any, {} as any, {} as any);
    const skeleton = (service as any).listSkeleton(true, 'https://x/l', 'did:i', 'uH4sI');
    expect(skeleton.credentialSubject.ttl).toBe(90000);
    expect(skeleton['@context']).toEqual(['https://www.w3.org/ns/credentials/v2']);
  });
});

describe('StatusListService — pending revocations and the stale alert', () => {
  const make = (count: number, oldestUpdated: Date | null) => {
    const prisma = {
      verifiableCredentials: {
        // the first call counts revocations, the second suspension changes
        count: jest.fn().mockResolvedValueOnce(count).mockResolvedValue(0),
        findFirst: jest.fn().mockResolvedValue(oldestUpdated ? { updated_at: oldestUpdated } : null),
      },
    };
    const service = new StatusListService(prisma as any, {} as any, {} as any);
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, error, prisma };
  };
  afterEach(() => {
    delete process.env.STATUS_SYNC_ALERT_AFTER_MS;
    jest.restoreAllMocks();
  });

  it('reports how many are waiting and how long the oldest has waited', async () => {
    const { service } = make(3, new Date(Date.now() - 60000));
    const stats = await service.pendingStats();
    expect(stats.count).toBe(3);
    expect(stats.oldestAgeMs).toBeGreaterThanOrEqual(59000);
  });

  it('raises an alert when the oldest has waited longer than the limit', async () => {
    const { service, error } = make(2, new Date(Date.now() - 20 * 60 * 1000));
    expect(await service.alertOnStalePending()).toBe(true);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('STATUS_SYNC_ALERT 2 status change(s)'));
  });

  it('stays quiet for a recent one, and when nothing is waiting', async () => {
    const recent = make(1, new Date(Date.now() - 1000));
    expect(await recent.service.alertOnStalePending()).toBe(false);
    const none = make(0, null);
    expect(await none.service.alertOnStalePending()).toBe(false);
    expect(none.error).not.toHaveBeenCalled();
  });

  it('the limit is configurable', async () => {
    process.env.STATUS_SYNC_ALERT_AFTER_MS = '500';
    const { service } = make(1, new Date(Date.now() - 2000));
    expect(await service.alertOnStalePending()).toBe(true);
  });
});

describe('StatusListService — full reconciliation, both directions', () => {
  // list "L": bits 1 and 7 are set; DB says credentials at 1 and 4 are revoked.
  const make = (setBits: number[], revokedInDb: Array<{ id: string; statusListIndex: number }>) => {
    const decoded = { length: 64, isRevoked: (i: number) => setBits.includes(i) };
    const update = jest.fn().mockResolvedValue({});
    const prisma = {
      revocationLists: { findMany: jest.fn().mockResolvedValue([{ issuer: 'did:i', allRevocationLists: ['L'] }]) },
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({ subject: { encodedList: 'x' } }),
        findMany: jest.fn().mockResolvedValue(revokedInDb),
        update,
      },
    };
    const service = new StatusListService(prisma as any, { decodeList: jest.fn().mockResolvedValue(decoded) } as any, {} as any);
    const apply = jest.fn().mockResolvedValue(1);
    (service as any).applyPendingRevocations = apply;
    const error = jest.spyOn((service as any).logger, 'error').mockImplementation(() => undefined);
    return { service, update, apply, error };
  };
  afterEach(() => jest.restoreAllMocks());

  it('revoked in the DB but the bit is off: flagged pending and applied again', async () => {
    const { service, update, apply } = make([1, 7], [{ id: 'c1', statusListIndex: 1 }, { id: 'c4', statusListIndex: 4 }]);
    const result = await service.reconcile();
    expect(update).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledWith({ where: { id: 'c4' }, data: { statusListSynced: false } });
    expect(apply).toHaveBeenCalledWith('L');
    expect(result.reapplied).toBe(1);
  });

  it('bit on but no revoked credential: reported, and nothing is ever cleared', async () => {
    const { service, update, error } = make([1, 7], [{ id: 'c1', statusListIndex: 1 }]);
    const result = await service.reconcile();
    expect(result.unexplainedBits).toBe(1); // bit 7
    expect(error).toHaveBeenCalledWith(expect.stringContaining('STATUS_RECONCILE_ALERT list L: 1 bit(s) set with no matching credential'));
    expect(update).not.toHaveBeenCalled(); // no write at all, so no clearing
  });

  it('a list that agrees with the database changes nothing and raises nothing', async () => {
    const { service, update, apply, error } = make([1, 4], [{ id: 'c1', statusListIndex: 1 }, { id: 'c4', statusListIndex: 4 }]);
    expect(await service.reconcile()).toEqual({ lists: 1, reapplied: 0, unexplainedBits: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });

  it('a missing list is reported, not skipped silently', async () => {
    const { service, error } = make([], []);
    ((service as any).prisma.verifiableCredentials.findUnique as jest.Mock).mockResolvedValue(null);
    expect((await service.reconcile()).lists).toBe(0);
    expect(error).toHaveBeenCalledWith(expect.stringContaining('STATUS_RECONCILE_ALERT list L'));
  });
});

describe('StatusListService — the list is signed without a proof key, and served with a clean proof', () => {
  const real = { type: 'Ed25519Signature2020', proofValue: 'z123' };

  it('no list skeleton carries a proof key (the signer would answer with [ {}, proof ])', () => {
    const service = new StatusListService({} as any, {} as any, {} as any);
    for (const bitstring of [true, false]) {
      const skeleton = (service as any).listSkeleton(bitstring, 'list-1', 'did:i', 'uH4sI');
      expect(Object.prototype.hasOwnProperty.call(skeleton, 'proof')).toBe(false);
    }
  });

  it('what the signer returns as an array becomes one proof object', async () => {
    const identity: any = { signVC: jest.fn().mockResolvedValue({ proof: [{}, real] }) };
    const service = new StatusListService({} as any, {} as any, identity);
    expect((await (service as any).signList({ id: 'l' }, 'did:i')).proof).toEqual(real);
  });

  it('what is stored is the document the SIGNER returned (it added the suite context before signing), not our skeleton', async () => {
    const SUITE = 'https://w3id.org/security/suites/ed25519-2020/v1';
    const skeleton = { '@context': ['https://www.w3.org/ns/credentials/v2'], id: 'l', issuer: 'did:i' };
    const identity: any = {
      signVC: jest.fn().mockResolvedValue({ ...skeleton, '@context': [...skeleton['@context'], SUITE], proof: real }),
    };
    const service = new StatusListService({} as any, {} as any, identity);
    const signed = await (service as any).signList(skeleton, 'did:i');
    expect(signed['@context']).toEqual(['https://www.w3.org/ns/credentials/v2', SUITE]);
    expect(signed.proof).toEqual(real);
    expect(skeleton['@context']).toEqual(['https://www.w3.org/ns/credentials/v2']); // skeleton untouched
  });

  it('a list stored without the suite context is served in the form that was signed', async () => {
    const prisma: any = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({
          type: ['VerifiableCredential', 'BitstringStatusListCredential'], subject: { encodedList: 'uH4sI' },
          signed: { '@context': ['https://www.w3.org/ns/credentials/v2'], id: 'l', proof: real },
        }),
      },
    };
    const service = new StatusListService(prisma, {} as any, {} as any);
    expect(((await service.getStatusListCredential('l')) as any)['@context']).toEqual([
      'https://www.w3.org/ns/credentials/v2',
      'https://w3id.org/security/suites/ed25519-2020/v1',
    ]);
  });

  it('a list stored with the array form is served with a clean proof (list and token endpoints share the data)', async () => {
    const prisma: any = {
      verifiableCredentials: {
        findUnique: jest.fn().mockResolvedValue({ type: ['VerifiableCredential', 'BitstringStatusListCredential'], subject: { encodedList: 'uH4sI' }, signed: { id: 'l', proof: [{}, real] } }),
      },
    };
    const service = new StatusListService(prisma, {} as any, {} as any);
    expect((await service.getStatusListCredential('l')) as any).toEqual({ id: 'l', proof: real });
    expect((await service.getStatusListCredentialWithMeta('l')).signed).toEqual({ id: 'l', proof: real });
  });
});

