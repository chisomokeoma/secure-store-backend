import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { TradesService } from './trades.service';

/**
 * Closes marketplace listings that have lapsed and releases their goods
 * (FLOW-06). Same cadence and single-instance caveat as the pledge expiry
 * job: each close is conditional and its ledger step idempotent, so a missed
 * or repeated tick is harmless.
 */
@Injectable()
export class TradesCleanupService {
  private readonly log = new Logger(TradesCleanupService.name);

  constructor(private readonly trades: TradesService) {}

  @Cron(CronExpression.EVERY_10_MINUTES)
  async expireListings() {
    try {
      const { expired, failed } = await this.trades.expireListings();
      if (expired > 0) this.log.log(`Expired ${expired} listing(s)`);
      if (failed.length) {
        this.log.error(
          `${failed.length} listing(s) could not expire: ${failed.join(', ')}`,
        );
      }
    } catch (err) {
      this.log.error('Listing expiry job failed', err as Error);
    }
  }
}
