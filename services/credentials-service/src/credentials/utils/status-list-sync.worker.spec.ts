import { StatusListSyncWorker } from './status-list-sync.worker';

const makeStatusList = (over: any = {}) => ({
  applyPendingRevocations: jest.fn().mockResolvedValue(0),
  applyPendingSuspensions: jest.fn().mockResolvedValue(0),
  alertOnStalePending: jest.fn().mockResolvedValue(false),
  reconcile: jest.fn().mockResolvedValue({ lists: 1, reapplied: 0, unexplainedBits: 0 }),
  ...over,
});

describe('StatusListSyncWorker', () => {
  afterEach(() => {
    delete process.env.STATUS_LIST_ENABLED;
    delete process.env.STATUS_SYNC_INTERVAL_MS;
    delete process.env.STATUS_RECONCILE_INTERVAL_MS;
    jest.useRealTimers();
  });

  it('runOnce applies pending revocations and checks whether any has waited too long', async () => {
    const statusList = makeStatusList({ applyPendingRevocations: jest.fn().mockResolvedValue(2) });
    await new StatusListSyncWorker(statusList as any).runOnce();
    expect(statusList.applyPendingRevocations).toHaveBeenCalledTimes(1);
    expect(statusList.alertOnStalePending).toHaveBeenCalledTimes(1);
  });

  it('runOnce also applies pending suspensions and reinstatements', async () => {
    const statusList = makeStatusList({ applyPendingSuspensions: jest.fn().mockResolvedValue(3) });
    await new StatusListSyncWorker(statusList as any).runOnce();
    expect(statusList.applyPendingSuspensions).toHaveBeenCalledTimes(1);
  });

  it('a failing run does not throw and the next run still happens', async () => {
    const statusList = makeStatusList({
      applyPendingRevocations: jest.fn().mockRejectedValueOnce(new Error('x')).mockResolvedValue(0),
    });
    const worker = new StatusListSyncWorker(statusList as any);
    await worker.runOnce();
    await worker.runOnce();
    expect(statusList.applyPendingRevocations).toHaveBeenCalledTimes(2);
  });

  it('does not start overlapping runs', async () => {
    let release: () => void;
    const statusList = makeStatusList({
      applyPendingRevocations: jest.fn().mockImplementation(() => new Promise<number>((r) => (release = () => r(0)))),
    });
    const worker = new StatusListSyncWorker(statusList as any);
    const first = worker.runOnce();
    await worker.runOnce();
    expect(statusList.applyPendingRevocations).toHaveBeenCalledTimes(1);
    release();
    await first;
  });

  it('reconcileOnce runs the full comparison, never overlaps, and survives a failure', async () => {
    let release: () => void;
    const statusList = makeStatusList({
      reconcile: jest.fn().mockImplementationOnce(() => new Promise((r) => (release = () => r({ lists: 0, reapplied: 0, unexplainedBits: 0 })))).mockRejectedValueOnce(new Error('boom')).mockResolvedValue({ lists: 0, reapplied: 0, unexplainedBits: 0 }),
    });
    const worker = new StatusListSyncWorker(statusList as any);
    const first = worker.reconcileOnce();
    await worker.reconcileOnce(); // skipped: one is already running
    expect(statusList.reconcile).toHaveBeenCalledTimes(1);
    release();
    await first;
    await expect(worker.reconcileOnce()).resolves.toBeUndefined(); // the failure does not escape
    await worker.reconcileOnce();
    expect(statusList.reconcile).toHaveBeenCalledTimes(3);
  });

  it('is off when the feature is off', () => {
    jest.useFakeTimers();
    const statusList = makeStatusList();
    new StatusListSyncWorker(statusList as any).onModuleInit();
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(statusList.applyPendingRevocations).not.toHaveBeenCalled();
    expect(statusList.reconcile).not.toHaveBeenCalled();
  });

  it('each job can be turned off with 0', () => {
    jest.useFakeTimers();
    process.env.STATUS_LIST_ENABLED = 'true';
    process.env.STATUS_SYNC_INTERVAL_MS = '0';
    process.env.STATUS_RECONCILE_INTERVAL_MS = '0';
    const statusList = makeStatusList();
    new StatusListSyncWorker(statusList as any).onModuleInit();
    jest.advanceTimersByTime(24 * 60 * 60 * 1000);
    expect(statusList.applyPendingRevocations).not.toHaveBeenCalled();
    expect(statusList.reconcile).not.toHaveBeenCalled();
  });

  it('sync runs every interval; the first reconcile follows shortly after start, then on its own interval', async () => {
    jest.useFakeTimers();
    process.env.STATUS_LIST_ENABLED = 'true';
    process.env.STATUS_SYNC_INTERVAL_MS = '1000';
    process.env.STATUS_RECONCILE_INTERVAL_MS = '3600000';
    const statusList = makeStatusList();
    const worker = new StatusListSyncWorker(statusList as any);
    worker.onModuleInit();
    expect(statusList.applyPendingRevocations).toHaveBeenCalledTimes(1); // at start
    await jest.advanceTimersByTimeAsync(3000);
    expect(statusList.applyPendingRevocations).toHaveBeenCalledTimes(4);
    expect(statusList.reconcile).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(58000); // 61 s in: the first pass
    expect(statusList.reconcile).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(3600000);
    expect(statusList.reconcile.mock.calls.length).toBeGreaterThanOrEqual(2);
    worker.onModuleDestroy();
  });
});
