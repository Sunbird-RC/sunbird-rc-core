import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { StatusListService } from './status-list.service';

// Keeps published status lists in step with the database.
//  - every STATUS_SYNC_INTERVAL_MS (default 1 min): applies revocations and
//    suspension changes that are in the DB but not yet on their list, and raises an alert when one has been
//    waiting longer than STATUS_SYNC_ALERT_AFTER_MS.
//  - every STATUS_RECONCILE_INTERVAL_MS (default 6 h): compares the DB with every
//    list in both directions (see StatusListService.reconcile).
// 0 turns a job off. Safe on several replicas: list updates are compare-and-swap
// and re-applying a bit is harmless. Nothing here ever turns a revocation bit off.
@Injectable()
export class StatusListSyncWorker implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(StatusListSyncWorker.name);
  private timers: NodeJS.Timeout[] = [];
  private running = false;
  private reconciling = false;

  constructor(private readonly statusList: StatusListService) {}

  onModuleInit() {
    if (process.env.STATUS_LIST_ENABLED !== 'true') return;
    const sync = Number(process.env.STATUS_SYNC_INTERVAL_MS ?? 60000);
    const reconcile = Number(process.env.STATUS_RECONCILE_INTERVAL_MS ?? 6 * 60 * 60 * 1000);
    if (sync) {
      this.timers.push(setInterval(() => void this.runOnce(), sync));
      void this.runOnce();
    }
    if (reconcile) {
      this.timers.push(setInterval(() => void this.reconcileOnce(), reconcile));
      this.timers.push(setTimeout(() => void this.reconcileOnce(), 60000)); // first pass shortly after start
    }
    this.timers.forEach((t) => t.unref());
  }

  onModuleDestroy() {
    this.timers.forEach((t) => clearInterval(t));
  }

  async runOnce() {
    if (this.running) return;
    this.running = true;
    try {
      const applied = await this.statusList.applyPendingRevocations();
      if (applied) this.logger.log(`Applied ${applied} pending revocation(s) to status lists`);
      const suspended = await this.statusList.applyPendingSuspensions();
      if (suspended) this.logger.log(`Applied ${suspended} pending suspension change(s) to status lists`);
      await this.statusList.alertOnStalePending();
    } catch (err) {
      this.logger.error('Status list sync failed', err);
    } finally {
      this.running = false;
    }
  }

  async reconcileOnce() {
    if (this.reconciling) return;
    this.reconciling = true;
    try {
      const r = await this.statusList.reconcile();
      this.logger.log(
        `Reconciled ${r.lists} status list(s): ${r.reapplied} revocation(s) re-applied, ${r.unexplainedBits} unexplained bit(s)`
      );
    } catch (err) {
      this.logger.error('Status list reconciliation failed', err);
    } finally {
      this.reconciling = false;
    }
  }
}
