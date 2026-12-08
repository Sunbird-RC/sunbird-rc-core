import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { SigningKey } from '@prisma/client';
import { v4 as uuid } from 'uuid';
import { PrismaService } from '../utils/prisma.service';
import { KEY_PROVIDER, KeyAlgorithm, KeyProvider } from './key-provider';

export type SigningKeyRecord = SigningKey;

@Injectable()
export class KeyRegistryService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(KEY_PROVIDER) private readonly provider?: KeyProvider,
  ) {}

  static buildKeyRef(authority?: string | null): string {
    const scope = (authority || 'default')
      .toLowerCase()
      .replace(/[^a-z0-9]/g, '-')
      .split('-').filter(Boolean).join('-')
      .slice(0, 40) || 'default';
    return `rc-${scope}-${uuid().replace(/-/g, '')}`;
  }

  register(rec: { id: string; did: string; provider: string; keyRef: string; algorithm: KeyAlgorithm; authority?: string | null }) {
    return this.prisma.signingKey.create({ data: { ...rec, authority: rec.authority ?? null } });
  }

  async findById(id: string) {
    const find = () => this.prisma.signingKey.findUnique({ where: { id } });
    return (await find()) ?? ((await this.adoptLegacyKeys(id.split('#')[0])) ? find() : null);
  }

  async findActive(did: string, algorithm: KeyAlgorithm) {
    const find = () => this.prisma.signingKey.findFirst({
      where: { did, algorithm, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
    });
    return (await find()) ?? ((await this.adoptLegacyKeys(did)) ? find() : null);
  }

  // Registers keys the provider already holds for a DID (KEY_PROVIDER=vault-kv: keys stored by v2.1), so they
  // sign through the registry, audit and authority checks like any other key. Returns true if any were added.
  private async adoptLegacyKeys(did: string): Promise<boolean> {
    if (!this.provider?.legacyKeys || !did) return false;
    const known = new Set((await this.prisma.signingKey.findMany({ where: { did } })).map((k) => k.id));
    let added = false;
    for (const key of await this.provider.legacyKeys(did)) {
      if (known.has(key.id)) continue;
      try {
        await this.register({ id: key.id, did, provider: this.provider.name, keyRef: key.keyRef, algorithm: key.algorithm });
        Logger.log(`Registered existing key ${key.id} (${key.algorithm}) held by '${this.provider.name}'`, 'KeyRegistry');
      } catch (err) {
        // Another request registering the same key first is fine; any other failure is not.
        if (!(await this.prisma.signingKey.findUnique({ where: { id: key.id } }))) throw err;
      }
      added = true;
    }
    return added;
  }

  listByAlgorithm(algorithm: KeyAlgorithm) {
    return this.prisma.signingKey.findMany({ where: { algorithm } });
  }

  listByDid(did: string) {
    return this.prisma.signingKey.findMany({ where: { did }, orderBy: { createdAt: 'asc' } });
  }

  setStatus(id: string, status: 'ACTIVE' | 'RETIRED' | 'REVOKED') {
    return this.prisma.signingKey.update({ where: { id }, data: { status } });
  }

  async remove(id: string): Promise<void> {
    await this.prisma.signingKey.delete({ where: { id } });
  }
}
