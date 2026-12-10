import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';
import { StatusListSyncWorker } from './credentials/utils/status-list-sync.worker';
import { CredentialsService } from './credentials/credentials.service';
import { StatusListService } from './credentials/utils/status-list.service';

describe('AppModule wiring', () => {
  it('resolves the status list service and its sync worker', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(module.get(StatusListService, { strict: false })).toBeDefined();
    expect(module.get(StatusListSyncWorker, { strict: false })).toBeDefined();
    await module.get(CredentialsService, { strict: false }).init();
    await module.close();
  });
});
