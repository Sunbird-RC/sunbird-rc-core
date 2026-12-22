import { BadRequestException, ConflictException, InternalServerErrorException, NotFoundException } from '@nestjs/common';
import { CredentialsService } from './credentials.service';

const services: CredentialsService[] = [];
afterAll(async () => {
  await Promise.all(services.map((s) => s.init()));
});

const stored = (status = 'ISSUED') => ({
  id: 'c1',
  issuer: 'did:i',
  status,
  statusListCredential: 'list-1',
  statusListIndex: 7,
});

const build = (env: Record<string, string> = { STATUS_LIST_ENABLED: 'true', STATUS_LIST_CREDENTIAL_VERSION: '2.0' }) => {
  delete process.env.STATUS_LIST_CREDENTIAL_VERSION;
  Object.assign(process.env, env);
  const prisma: any = {
    verifiableCredentials: {
      findUnique: jest.fn().mockResolvedValue(stored()),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      create: jest.fn(),
    },
    credentialStatusEvents: { create: jest.fn().mockResolvedValue({}) },
    $transaction: jest.fn(async (fn: any) => fn(prisma)),
  };
  const statusList = {
    applyPendingRevocations: jest.fn().mockResolvedValue(1),
    releaseIndex: jest.fn().mockResolvedValue(undefined),
    allocateIndex: jest.fn(),
    buildCredentialStatus: jest.fn(),
  };
  const schemaUtils = {
    getCredentialSchema: jest.fn().mockResolvedValue({ schema: {} }),
    verifyCredentialSubject: jest.fn().mockResolvedValue({ valid: true }),
  };
  const identity = { generateIdentifier: jest.fn().mockResolvedValue([{ id: 'did:cred' }]) };
  const formatService = { signInFormat: jest.fn() };
  const service = new CredentialsService(
    prisma as any,
    identity as any,
    {} as any,
    schemaUtils as any,
    formatService as any,
    statusList as any
  );
  services.push(service);
  return { service, prisma, statusList, formatService };
};

describe('CredentialsService.deleteCredential', () => {
  afterEach(() => delete process.env.STATUS_LIST_ENABLED);

  it('marks the credential REVOKED and pending (statusListSynced=false), then applies it to its list', async () => {
    const { service, prisma, statusList } = build();
    await service.deleteCredential('c1');
    expect(prisma.verifiableCredentials.updateMany).toHaveBeenCalledWith({
      where: { id: 'c1', status: 'ISSUED' },
      data: { status: 'REVOKED', statusListSynced: false, updated_at: expect.any(Date) },
    });
    expect(statusList.applyPendingRevocations).toHaveBeenCalledWith('list-1');
  });

  it('the old DELETE route writes the revocation to the status history with reason UNSPECIFIED', async () => {
    const { service, prisma } = build();
    await service.deleteCredential('c1');
    expect(prisma.credentialStatusEvents.create).toHaveBeenCalledWith({
      data: {
        credentialId: 'c1',
        action: 'REVOKE',
        fromStatus: 'ISSUED',
        toStatus: 'REVOKED',
        reasonCode: 'UNSPECIFIED',
        note: null,
      },
    });
  });

  it('revoking a SUSPENDED credential works and records where it came from', async () => {
    const { service, prisma } = build();
    prisma.verifiableCredentials.findUnique.mockResolvedValue(stored('SUSPENDED'));
    await service.deleteCredential('c1');
    expect(prisma.credentialStatusEvents.create.mock.calls[0][0].data).toMatchObject({
      fromStatus: 'SUSPENDED',
      toStatus: 'REVOKED',
      reasonCode: 'UNSPECIFIED',
    });
  });

  it('revoking an already revoked credential changes nothing and adds no history, but still retries the list', async () => {
    const { service, prisma, statusList } = build();
    prisma.verifiableCredentials.findUnique.mockResolvedValue(stored('REVOKED'));
    await service.deleteCredential('c1');
    expect(prisma.verifiableCredentials.updateMany).not.toHaveBeenCalled();
    expect(prisma.credentialStatusEvents.create).not.toHaveBeenCalled();
    expect(statusList.applyPendingRevocations).toHaveBeenCalledWith('list-1');
  });

  it('an unknown credential is a 404, not a 500', async () => {
    const { service, prisma } = build();
    prisma.verifiableCredentials.findUnique.mockResolvedValue(null);
    await expect(service.deleteCredential('nope')).rejects.toThrow(NotFoundException);
  });

  describe('a concurrent status change', () => {
    it('reads the status and changes it in one transaction, and the history row is written in that transaction too', async () => {
      const { service, prisma } = build();
      await service.deleteCredential('c1');
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(prisma.verifiableCredentials.findUnique).toHaveBeenCalled();
      expect(prisma.credentialStatusEvents.create).toHaveBeenCalledTimes(1);
    });

    it('a suspend that lands first: reads again and records SUSPENDED as the status that was replaced, not ISSUED', async () => {
      const { service, prisma } = build();
      prisma.verifiableCredentials.findUnique
        .mockResolvedValueOnce(stored('ISSUED')) // first try: read
        .mockResolvedValueOnce(stored('SUSPENDED')) // second try: read again
        .mockResolvedValueOnce(stored('REVOKED')); // after the update
      prisma.verifiableCredentials.updateMany.mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
      const res = await service.deleteCredential('c1');
      expect(prisma.verifiableCredentials.updateMany.mock.calls.map((c: any[]) => c[0].where.status)).toEqual(['ISSUED', 'SUSPENDED']);
      expect(prisma.credentialStatusEvents.create).toHaveBeenCalledTimes(1);
      expect(prisma.credentialStatusEvents.create.mock.calls[0][0].data).toMatchObject({ fromStatus: 'SUSPENDED', toStatus: 'REVOKED' });
      expect(res).toMatchObject({ status: 'REVOKED' });
    });

    it('another revoke that lands first: no second history row', async () => {
      const { service, prisma, statusList } = build();
      prisma.verifiableCredentials.findUnique
        .mockResolvedValueOnce(stored('ISSUED'))
        .mockResolvedValueOnce(stored('REVOKED'));
      prisma.verifiableCredentials.updateMany.mockResolvedValueOnce({ count: 0 });
      await service.deleteCredential('c1');
      expect(prisma.credentialStatusEvents.create).not.toHaveBeenCalled();
      expect(statusList.applyPendingRevocations).toHaveBeenCalledWith('list-1');
    });

    it('a credential that keeps changing: gives up after 3 tries with a 409, and writes no history', async () => {
      const { service, prisma } = build();
      prisma.verifiableCredentials.updateMany.mockResolvedValue({ count: 0 });
      await expect(service.deleteCredential('c1')).rejects.toThrow(ConflictException);
      expect(prisma.verifiableCredentials.updateMany).toHaveBeenCalledTimes(3);
      expect(prisma.credentialStatusEvents.create).not.toHaveBeenCalled();
    });

    it('a failure while writing the history rolls the revoke back and is a 500', async () => {
      const { service, prisma, statusList } = build();
      prisma.credentialStatusEvents.create.mockRejectedValue(new Error('db down'));
      await expect(service.deleteCredential('c1')).rejects.toThrow(InternalServerErrorException);
      expect(statusList.applyPendingRevocations).not.toHaveBeenCalled();
    });
  });

  it('still succeeds when the list update fails: the DB revocation stands and stays pending for the worker', async () => {
    const { service, statusList } = build();
    statusList.applyPendingRevocations.mockRejectedValue(new Error('identity down'));
    await expect(service.deleteCredential('c1')).resolves.toMatchObject({ id: 'c1' });
  });

  it('does not touch the list when the feature is off (revocation stays pending in the DB)', async () => {
    const { service, statusList } = build({ STATUS_LIST_ENABLED: 'false' });
    await service.deleteCredential('c1');
    expect(statusList.applyPendingRevocations).not.toHaveBeenCalled();
  });
});

describe('CredentialsService.issueCredential', () => {
  afterEach(() => delete process.env.STATUS_LIST_ENABLED);
  const request = () =>
    ({
      credential: { '@context': ['https://www.w3.org/2018/credentials/v1'], issuer: 'did:i', credentialSubject: { id: 'did:s' } },
      credentialSchemaId: 's',
      credentialSchemaVersion: '1.0.0',
    } as any);

  it('refuses to issue (and signs nothing) when a status index cannot be allocated', async () => {
    const { service, statusList, formatService, prisma } = build();
    statusList.allocateIndex.mockRejectedValue(new Error('db down'));
    await expect(service.issueCredential(request())).rejects.toThrow(InternalServerErrorException);
    expect(formatService.signInFormat).not.toHaveBeenCalled();
    expect(prisma.verifiableCredentials.create).not.toHaveBeenCalled();
  });

  describe('positions reserved for a credential that is not issued', () => {
    const reserve = (b: ReturnType<typeof build>) => {
      b.statusList.allocateIndex
        .mockResolvedValueOnce({ statusListCredential: 'rev-list', index: 11 })
        .mockResolvedValueOnce({ statusListCredential: 'sus-list', index: 22 });
      b.statusList.buildCredentialStatus.mockImplementation((list: string, index: number, purpose = 'revocation') => ({ statusPurpose: purpose, list, index }));
    };
    const v2 = () => {
      const r = request();
      r.credential['@context'] = ['https://www.w3.org/ns/credentials/v2'];
      return r;
    };
    afterEach(() => delete process.env.STATUS_SUSPENSION_ENABLED);

    it('a signing failure gives back both positions', async () => {
      const b = build();
      reserve(b);
      b.formatService.signInFormat.mockRejectedValue(new Error('identity down'));
      await expect(b.service.issueCredential(v2())).rejects.toThrow(InternalServerErrorException);
      expect(b.statusList.releaseIndex.mock.calls).toEqual([
        ['rev-list', 11, 'did:i', 'revocation'],
        ['sus-list', 22, 'did:i', 'suspension'],
      ]);
    });

    it('a request the signer refuses (400) gives them back too, and is still a 400', async () => {
      const b = build();
      reserve(b);
      b.formatService.signInFormat.mockRejectedValue(new BadRequestException('reserved claim name'));
      await expect(b.service.issueCredential(v2())).rejects.toThrow(BadRequestException);
      expect(b.statusList.releaseIndex).toHaveBeenCalledTimes(2);
    });

    it('a failure while saving gives them back, and the original error is the one thrown', async () => {
      const b = build();
      reserve(b);
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      const dbError = new Error('insert failed');
      b.prisma.verifiableCredentials.create.mockRejectedValue(dbError);
      await expect(b.service.issueCredential(v2())).rejects.toBe(dbError);
      expect(b.statusList.releaseIndex).toHaveBeenCalledTimes(2);
    });

    it('when the suspension position cannot be reserved, the revocation position is given back', async () => {
      const b = build();
      b.statusList.allocateIndex.mockResolvedValueOnce({ statusListCredential: 'rev-list', index: 11 }).mockRejectedValueOnce(new Error('db down'));
      b.statusList.buildCredentialStatus.mockReturnValue({});
      await expect(b.service.issueCredential(v2())).rejects.toThrow(InternalServerErrorException);
      expect(b.statusList.releaseIndex.mock.calls).toEqual([['rev-list', 11, 'did:i', 'revocation']]);
      expect(b.formatService.signInFormat).not.toHaveBeenCalled();
    });

    it('with suspension off only the one position exists to give back', async () => {
      const b = build({ STATUS_LIST_ENABLED: 'true', STATUS_LIST_CREDENTIAL_VERSION: '2.0', STATUS_SUSPENSION_ENABLED: 'false' });
      reserve(b);
      b.formatService.signInFormat.mockRejectedValue(new Error('identity down'));
      await expect(b.service.issueCredential(v2())).rejects.toThrow(InternalServerErrorException);
      expect(b.statusList.releaseIndex.mock.calls).toEqual([['rev-list', 11, 'did:i', 'revocation']]);
    });

    it('a failing release never hides the real error', async () => {
      const b = build();
      reserve(b);
      b.statusList.releaseIndex.mockRejectedValue(new Error('release failed'));
      b.formatService.signInFormat.mockRejectedValue(new BadRequestException('reserved claim name'));
      await expect(b.service.issueCredential(v2())).rejects.toThrow('reserved claim name');
    });

    it('nothing is given back when the credential is issued', async () => {
      const b = build();
      reserve(b);
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      b.prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      await b.service.issueCredential(v2());
      expect(b.statusList.releaseIndex).not.toHaveBeenCalled();
    });
  });

  describe('errors from signing', () => {
    it('a request the signer refuses (400) is returned as 400, not turned into a 500', async () => {
      const { service, statusList, formatService } = build();
      statusList.allocateIndex.mockResolvedValue({ statusListCredential: 'list-1', index: 3 });
      statusList.buildCredentialStatus.mockReturnValue({ type: 'BitstringStatusListEntry' });
      formatService.signInFormat.mockRejectedValue(new BadRequestException('reserved claim name'));
      await expect(service.issueCredential(request())).rejects.toThrow(BadRequestException);
    });

    it('an issuer given as an object is signed with its DID string, not the object', async () => {
      const { service, statusList, formatService, prisma } = build();
      statusList.allocateIndex.mockResolvedValue({ statusListCredential: 'list-1', index: 3 });
      statusList.buildCredentialStatus.mockReturnValue({ type: 'BitstringStatusListEntry' });
      formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      const req = request();
      req.credential.issuer = { id: 'did:i', name: 'Issuer' } as any;
      await service.issueCredential(req);
      expect(formatService.signInFormat.mock.calls[0][1]).toBe('did:i');
    });

    it.each([
      ['a subject without an id', { name: 'x' }, null],
      ['several subjects', [{ id: 'did:s1' }, { id: 'did:s2' }], null],
      ['a subject with an id', { id: 'did:s1' }, 'did:s1'],
    ])('stores the subject id for %s as %p', async (_label, subject, expected) => {
      const { service, statusList, formatService, prisma } = build();
      statusList.allocateIndex.mockResolvedValue({ statusListCredential: 'list-1', index: 3 });
      statusList.buildCredentialStatus.mockReturnValue({ type: 'BitstringStatusListEntry' });
      formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      const req = request();
      req.credential.credentialSubject = subject as any;
      await service.issueCredential(req);
      expect(prisma.verifiableCredentials.create.mock.calls[0][0].data.subjectId).toBe(expected);
    });

    it.each([['dc+sd-jwt'], ['mso_mdoc'], ['jwt_vc_json']])('a list of subjects is a 400 for %s and nothing is signed', async (format) => {
      const { service, formatService } = build();
      const req: any = request();
      req.format = format;
      req.credential.credentialSubject = [{ id: 'did:s1' }, { id: 'did:s2' }];
      await expect(service.issueCredential(req)).rejects.toThrow(BadRequestException);
      expect(formatService.signInFormat).not.toHaveBeenCalled();
    });

    it.each([[undefined], [null], [''], [{}], [{ name: 'no id' }], [42]])('an issuer of %p is a 400 and nothing is signed', async (issuer) => {
      const { service, formatService } = build();
      const req = request();
      req.credential.issuer = issuer as any;
      await expect(service.issueCredential(req)).rejects.toThrow(BadRequestException);
      expect(formatService.signInFormat).not.toHaveBeenCalled();
    });

    it('an issuer identity-service does not know (404 while allocating the status position) stays a 404', async () => {
      const { service, statusList, formatService } = build();
      statusList.allocateIndex.mockRejectedValue(new NotFoundException('Signer DID not found!'));
      await expect(service.issueCredential(request())).rejects.toThrow(NotFoundException);
      expect(formatService.signInFormat).not.toHaveBeenCalled();
    });

    it('any other signing failure is still a 500', async () => {
      const { service, statusList, formatService } = build();
      statusList.allocateIndex.mockResolvedValue({ statusListCredential: 'list-1', index: 3 });
      statusList.buildCredentialStatus.mockReturnValue({ type: 'BitstringStatusListEntry' });
      formatService.signInFormat.mockRejectedValue(new Error('identity down'));
      await expect(service.issueCredential(request())).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('embedding the status entry', () => {
    const V1 = 'https://www.w3.org/2018/credentials/v1';
    const V2 = 'https://www.w3.org/ns/credentials/v2';
    afterEach(() => delete process.env.STATUS_LIST_CREDENTIAL_VERSION);
    const run = async (credential: any, format?: string, env: Record<string, string> = {}) => {
      const b = build({ STATUS_LIST_ENABLED: 'true', ...env });
      b.statusList.allocateIndex.mockResolvedValue({ statusListCredential: 'list-1', index: 3 });
      b.statusList.buildCredentialStatus.mockReturnValue({ type: 'BitstringStatusListEntry', statusListIndex: '3' });
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      b.prisma.verifiableCredentials.create.mockResolvedValue({
        credential_schema: 's', updated_at: new Date(), tags: [], signed: {},
      });
      const req = request();
      req.credential = { ...req.credential, ...credential };
      if (format) req.format = format;
      await b.service.issueCredential(req);
      const [signedInput, , , opts] = b.formatService.signInFormat.mock.calls[0];
      return { b, signedInput, opts };
    };
    const v11 = () => ({
      '@context': [V1, 'https://example.org/contexts/edu/v1'],
      issuanceDate: '2026-01-01T00:00:00Z',
      expirationDate: '2030-01-01T00:00:00Z',
    });

    const convert = { STATUS_LIST_CREDENTIAL_VERSION: '2.0' };

    it('JSON-LD VC 1.1 with a status entry is issued as VC 2.0 when the operator asked for it: 2.0 context, validFrom / validUntil', async () => {
      const { signedInput, b } = await run(v11(), undefined, convert);
      expect(signedInput['@context']).toEqual([V2, 'https://example.org/contexts/edu/v1']);
      expect(signedInput.validFrom).toBe('2026-01-01T00:00:00Z');
      expect(signedInput.validUntil).toBe('2030-01-01T00:00:00Z');
      expect(signedInput.issuanceDate).toBeUndefined();
      expect(signedInput.expirationDate).toBeUndefined();
      expect(signedInput.credentialStatus).toEqual([
        { type: 'BitstringStatusListEntry', statusListIndex: '3' },
        { type: 'BitstringStatusListEntry', statusListIndex: '3' },
      ]);
      expect(b.prisma.verifiableCredentials.create.mock.calls[0][0].data).toMatchObject({
        statusListCredential: 'list-1',
        statusListIndex: 3,
        suspensionListCredential: 'list-1',
        suspensionListIndex: 3,
        issuanceDate: '2026-01-01T00:00:00Z',
        expirationDate: '2030-01-01T00:00:00Z',
      });
    });

    describe('JSON-LD VC 1.1 with the status list on, and the operator has not asked for conversion', () => {
      const refused = async (credential: any, env: Record<string, string> = {}) => {
        const b = build({ STATUS_LIST_ENABLED: 'true', ...env });
        const req = request();
        req.credential = { ...req.credential, ...credential };
        await expect(b.service.issueCredential(req)).rejects.toThrow(BadRequestException);
        const message = await b.service.issueCredential(req).catch((e: any) => e.message);
        expect(message).toContain('must be VC 2.0');
        expect(message).toContain('STATUS_LIST_CREDENTIAL_VERSION=2.0');
        // refused before a list position is reserved or anything is signed
        expect(b.statusList.allocateIndex).not.toHaveBeenCalled();
        expect(b.formatService.signInFormat).not.toHaveBeenCalled();
        expect(b.prisma.verifiableCredentials.create).not.toHaveBeenCalled();
      };

      it('is refused with a 400 that says what to do, and nothing is reserved or signed', async () => {
        await refused(v11());
      });

      it('a credential with no context at all is refused the same way', async () => {
        await refused({ '@context': undefined, issuanceDate: '2026-01-01T00:00:00Z' });
      });

      it('any other value of the switch does not turn conversion on', async () => {
        await refused(v11(), { STATUS_LIST_CREDENTIAL_VERSION: '1.1' });
      });
    });

    it('a JSON-LD credential that is already VC 2.0 is issued untouched without the switch', async () => {
      const { signedInput } = await run({ '@context': [V2], validFrom: '2026-02-02T00:00:00Z' });
      expect(signedInput['@context']).toEqual([V2]);
      expect(signedInput.validFrom).toBe('2026-02-02T00:00:00Z');
    });

    it('with the status list off a JSON-LD VC 1.1 credential is untouched and not refused', async () => {
      const b = build({ STATUS_LIST_ENABLED: 'false' });
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      b.prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      const req = request();
      req.credential = { ...req.credential, ...v11() };
      await b.service.issueCredential(req);
      const [signedInput] = b.formatService.signInFormat.mock.calls[0];
      expect(signedInput['@context']).toEqual([V1, 'https://example.org/contexts/edu/v1']);
      expect(signedInput.issuanceDate).toBe('2026-01-01T00:00:00Z');
      expect(b.statusList.allocateIndex).not.toHaveBeenCalled();
    });

    it('JWT VC keeps the caller\'s version: the 1.1 context and issuanceDate / expirationDate, with the status entry added', async () => {
      const { signedInput } = await run(v11(), 'jwt_vc_json');
      expect(signedInput['@context']).toEqual([V1, 'https://example.org/contexts/edu/v1']);
      expect(signedInput.issuanceDate).toBe('2026-01-01T00:00:00Z');
      expect(signedInput.expirationDate).toBe('2030-01-01T00:00:00Z');
      expect(signedInput.validFrom).toBeUndefined();
      expect(signedInput.validUntil).toBeUndefined();
      expect(signedInput.credentialStatus).toHaveLength(2);
    });

    it('a JWT VC that is already VC 2.0 is left as it is', async () => {
      const { signedInput } = await run({ '@context': [V2], validFrom: '2026-02-02T00:00:00Z' }, 'jwt_vc_json');
      expect(signedInput['@context']).toEqual([V2]);
      expect(signedInput.validFrom).toBe('2026-02-02T00:00:00Z');
    });

    it('a credential with no 1.1 context gets the 2.0 context first', async () => {
      const { signedInput } = await run({ '@context': ['https://example.org/c/v1'], issuanceDate: '2026-01-01T00:00:00Z' }, undefined, convert);
      expect(signedInput['@context']).toEqual([V2, 'https://example.org/c/v1']);
    });

    it('a credential that is already VC 2.0 is left as it is', async () => {
      const { signedInput } = await run({ '@context': [V2], validFrom: '2026-02-02T00:00:00Z' });
      expect(signedInput['@context']).toEqual([V2]);
      expect(signedInput.validFrom).toBe('2026-02-02T00:00:00Z');
    });

    it('an explicit validFrom is not overwritten by issuanceDate', async () => {
      const { signedInput } = await run({ '@context': [V1], issuanceDate: '2026-01-01T00:00:00Z', validFrom: '2026-03-03T00:00:00Z' }, undefined, convert);
      expect(signedInput.validFrom).toBe('2026-03-03T00:00:00Z');
    });

    it('SD-JWT VC keeps its data model (it uses the IETF status claim) and is told where its list entry is', async () => {
      const { signedInput, opts } = await run(v11(), 'vc+sd-jwt');
      expect(signedInput['@context']).toEqual([V1, 'https://example.org/contexts/edu/v1']);
      expect(signedInput.issuanceDate).toBe('2026-01-01T00:00:00Z');
      expect(opts.statusList).toEqual({ listId: 'list-1', index: 3 });
    });

    it('mdoc has no status reference, so it takes no list position at all', async () => {
      const b = build();
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: 'mdoc' });
      b.prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      const req = request();
      req.format = 'mso_mdoc';
      await b.service.issueCredential(req);
      expect(b.statusList.allocateIndex).not.toHaveBeenCalled();
      const [signedInput, , , opts] = b.formatService.signInFormat.mock.calls[0];
      expect(signedInput.credentialStatus).toBeUndefined();
      expect(opts.statusList).toBeUndefined();
      expect(b.prisma.verifiableCredentials.create.mock.calls[0][0].data.statusListIndex).toBeUndefined();
    });

    it('with the status feature off nothing is allocated and the credential is untouched', async () => {
      const b = build({ STATUS_LIST_ENABLED: 'false' });
      b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
      b.prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
      const req = request();
      req.credential['@context'] = [V1];
      await b.service.issueCredential(req);
      expect(b.statusList.allocateIndex).not.toHaveBeenCalled();
      expect(b.formatService.signInFormat.mock.calls[0][0]['@context']).toEqual([V1]);
    });

    describe('suspension entry', () => {
      afterEach(() => delete process.env.STATUS_SUSPENSION_ENABLED);
      const setup = (env: Record<string, string> = {}) => {
        const b = build({ STATUS_LIST_ENABLED: 'true', STATUS_LIST_CREDENTIAL_VERSION: '2.0', ...env });
        b.statusList.allocateIndex
          .mockResolvedValueOnce({ statusListCredential: 'rev-list', index: 11 })
          .mockResolvedValueOnce({ statusListCredential: 'sus-list', index: 22 });
        b.statusList.buildCredentialStatus.mockImplementation((list: string, index: number, purpose = 'revocation') => ({
          statusPurpose: purpose,
          list,
          index,
        }));
        b.formatService.signInFormat.mockResolvedValue({ signed: { a: 1 }, enveloped: undefined });
        b.prisma.verifiableCredentials.create.mockResolvedValue({ credential_schema: 's', updated_at: new Date(), tags: [], signed: {} });
        return b;
      };

      it('takes a second position from the issuer\'s SUSPENSION list and embeds both entries, revocation first', async () => {
        const b = setup();
        await b.service.issueCredential(request());
        expect(b.statusList.allocateIndex.mock.calls).toEqual([['did:i'], ['did:i', 'suspension']]);
        expect(b.formatService.signInFormat.mock.calls[0][0].credentialStatus).toEqual([
          { statusPurpose: 'revocation', list: 'rev-list', index: 11 },
          { statusPurpose: 'suspension', list: 'sus-list', index: 22 },
        ]);
        expect(b.prisma.verifiableCredentials.create.mock.calls[0][0].data).toMatchObject({
          statusListCredential: 'rev-list',
          statusListIndex: 11,
          suspensionListCredential: 'sus-list',
          suspensionListIndex: 22,
        });
      });

      it('the signer is told the REVOCATION position (the IETF claim carries revocation only)', async () => {
        const b = setup();
        const req = request();
        req.format = 'vc+sd-jwt';
        await b.service.issueCredential(req);
        expect(b.formatService.signInFormat.mock.calls[0][3].statusList).toEqual({ listId: 'rev-list', index: 11 });
      });

      it('STATUS_SUSPENSION_ENABLED=false: one position, a single entry, nothing suspension related stored', async () => {
        const b = setup({ STATUS_LIST_ENABLED: 'true', STATUS_SUSPENSION_ENABLED: 'false' });
        await b.service.issueCredential(request());
        expect(b.statusList.allocateIndex).toHaveBeenCalledTimes(1);
        const status = b.formatService.signInFormat.mock.calls[0][0].credentialStatus;
        expect(Array.isArray(status)).toBe(false);
        expect(b.prisma.verifiableCredentials.create.mock.calls[0][0].data.suspensionListIndex).toBeUndefined();
      });

      it('refuses to issue (and signs nothing) when the suspension position cannot be allocated', async () => {
        const b = setup();
        b.statusList.allocateIndex.mockReset();
        b.statusList.allocateIndex
          .mockResolvedValueOnce({ statusListCredential: 'rev-list', index: 11 })
          .mockRejectedValueOnce(new Error('db down'));
        await expect(b.service.issueCredential(request())).rejects.toThrow(InternalServerErrorException);
        expect(b.formatService.signInFormat).not.toHaveBeenCalled();
      });
    });
  });
});

describe('CredentialsService signature libraries', () => {
  it('concurrent callers share one load, so none sees a half-loaded set', async () => {
    const { service } = build();
    const first = service.init();
    expect(service.init()).toBe(first);
    await first;
    expect((service as any).map.vc).toBeDefined();
  });

  it('starts loading when the module starts, without waiting for the first request', async () => {
    const { service } = build();
    expect((service as any).librariesLoading).toBeNull();
    service.onModuleInit();
    expect((service as any).librariesLoading).not.toBeNull();
    await service.init();
  });

  it('a failed load is not remembered, the next call tries again', async () => {
    const { service } = build();
    await service.init();
    (service as any).librariesLoading = null;
    jest.spyOn(service as any, 'loadLibraries').mockRejectedValueOnce(new Error('import failed'));
    await expect(service.init()).rejects.toThrow('import failed');
    await expect(service.init()).resolves.toBeUndefined();
  });
});
