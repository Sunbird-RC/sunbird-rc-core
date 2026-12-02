import { Global, Logger, Module } from '@nestjs/common';
import { PrismaService } from '../utils/prisma.service';
import { KEY_PROVIDER } from './key-provider';
import { assertCapabilities, assertDefaultKeyType, createKeyProvider, requiredAlgorithms } from './key-provider.factory';
import { KeyRegistryService } from './key-registry.service';
import { SigningService } from './signing.service';

@Global()
@Module({
  providers: [
    PrismaService,
    KeyRegistryService,
    SigningService,
    {
      provide: KEY_PROVIDER,
      useFactory: async () => {
        const provider = await createKeyProvider();
        await assertCapabilities(provider, requiredAlgorithms());
        await assertDefaultKeyType(provider);
        Logger.log(`Signing keys held by KEY_PROVIDER '${provider.name}'`, 'KeysModule');
        if (provider.name === 'vault-kv') {
          Logger.warn(
            "KEY_PROVIDER 'vault-kv' loads private keys into identity-service (as v2.1 did); it does not keep keys inside a " +
            "signing boundary. Use 'vault-transit' or 'azure-keyvault' for that.",
            'KeysModule',
          );
        }
        return provider;
      },
    },
  ],
  exports: [SigningService, KeyRegistryService],
})
export class KeysModule {}
