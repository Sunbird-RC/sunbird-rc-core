import { Test } from '@nestjs/testing';
import { AppModule } from './app.module';
import { StatusListSyncWorker } from './credentials/utils/status-list-sync.worker';
import { CredentialsService } from './credentials/credentials.service';
import { StatusListService } from './credentials/utils/status-list.service';

// Guards the provider wiring (e.g. the status-list sync worker) without any
// database or other service: compile() resolves dependencies but does not start the app.
describe('AppModule wiring', () => {
  it('resolves the status list service and its sync worker', async () => {
    const module = await Test.createTestingModule({ imports: [AppModule] }).compile();
    expect(module.get(StatusListService, { strict: false })).toBeDefined();
    expect(module.get(StatusListSyncWorker, { strict: false })).toBeDefined();
    // the service's constructor starts async library imports: let them finish
    await module.get(CredentialsService, { strict: false }).init();
    await module.close();
  });
});
