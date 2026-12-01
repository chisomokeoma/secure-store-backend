import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InventoryReconService } from './inventory.recon';

/**
 * Runs the whole-database reconciliation every hour. A failure means goods
 * and the records that hold them disagree somewhere; it is logged at ERROR
 * with the failing checks so alerting (OPS-08) can page on it. The check is
 * read-only and never repairs anything by itself.
 */
@Injectable()
export class InventoryReconScheduler {
  private readonly log = new Logger(InventoryReconScheduler.name);

  constructor(private readonly recon: InventoryReconService) {}

  @Cron(CronExpression.EVERY_HOUR)
  async run(): Promise<void> {
    try {
      const trees = await this.recon.verifyAll();
      const holders = await this.recon.verifyHolders();
      const failures = [...trees.failures, ...holders.failures];
      if (failures.length) {
        this.log.error(
          `Inventory reconciliation failed: ${failures.join('; ')}`,
        );
      }
    } catch (err) {
      this.log.error('Inventory reconciliation could not run', err as Error);
    }
  }
}
