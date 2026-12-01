import { Injectable, Logger } from '@nestjs/common';
import { PENDING_PAYMENT_TTL_MINUTES } from './withdrawals.service';
import { Cron, CronExpression } from '@nestjs/schedule';
import { WithdrawalStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * How long a PENDING_PAYMENT withdrawal is allowed to sit before we treat
 * it as abandoned. Mirrors `PENDING_PAYMENT_TTL_MINUTES` in WithdrawalsService:
 * the soft reservation drops out of the availability calc at the same point
 * the row becomes a candidate for auto-rejection here.
 *
 * One value, shared with WithdrawalsService: keeping them in lock-step
 * prevents the "still reserved by no-one" zombie state.
 */

const AUTO_REJECTION_REASON =
  'Auto-expired: payment confirmation was not received in time.';

/**
 * Background cleanup for abandoned withdrawal flows.
 *
 * The lifecycle:
 *   1. WM (or client) submits a withdrawal → row created at PENDING_PAYMENT.
 *   2. If `confirmPayment` is never called, the row sits forever.
 *      The receipt stays ACTIVE (no ledger.hold happens until confirm), but
 *      the row clutters the WM's / admin's queue and looks "stuck."
 *
 * This service runs every 10 minutes, finds PENDING_PAYMENT withdrawals
 * older than the TTL, and marks them REJECTED with an auto-rejection
 * reason. No ledger work is required (no hold was ever placed), and the
 * client gets a single notification so they aren't surprised.
 *
 * Cadence note: 10 minutes is a balance — the TTL is 30 minutes, so a row
 * can linger for at worst (TTL + 10) = 40 minutes before cleanup. Tighter
 * cadence is fine but offers diminishing returns for our volume.
 */
@Injectable()
export class WithdrawalsCleanupService {
  private readonly log = new Logger(WithdrawalsCleanupService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_10_MINUTES, {
    name: 'withdrawals.expirePendingPayment',
  })
  async expirePendingPayment(): Promise<{ expired: number }> {
    try {
      return await this.expireBatch();
    } catch (err) {
      this.log.error('Withdrawal expiry job failed', err as Error);
      return { expired: 0 };
    }
  }

  /**
   * At most BATCH of the oldest abandoned requests per run (INF-03). Each is
   * expired by its own conditional update, so only the rows this run
   * actually moved are notified: another instance, or a payment confirmed
   * at the same moment, can't produce a second or a wrong notice.
   */
  private async expireBatch(): Promise<{ expired: number }> {
    const BATCH = 500;
    const cutoff = new Date(
      Date.now() - PENDING_PAYMENT_TTL_MINUTES * 60 * 1000,
    );
    const due = await this.prisma.withdrawal.findMany({
      where: {
        status: WithdrawalStatus.PENDING_PAYMENT,
        createdAt: { lt: cutoff },
      },
      select: { id: true, reference: true, clientId: true, tenantId: true },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
    });
    if (due.length === 0) return { expired: 0 }; // the common case

    let expired = 0;
    for (const w of due) {
      const moved = await this.prisma.withdrawal.updateMany({
        where: { id: w.id, status: WithdrawalStatus.PENDING_PAYMENT },
        data: {
          status: WithdrawalStatus.REJECTED,
          rejectionReason: AUTO_REJECTION_REASON,
        },
      });
      if (moved.count !== 1) continue;
      expired += 1;
      void this.notifications.notifyUser(w.clientId, {
        tenantId: w.tenantId,
        type: 'WITHDRAWAL_REJECTED',
        title: 'Withdrawal request expired',
        body:
          `${w.reference} was automatically cancelled because payment was ` +
          `not confirmed within ${PENDING_PAYMENT_TTL_MINUTES} minutes. ` +
          `If you still want to withdraw, please start a new request.`,
        relatedEntityType: 'withdrawal',
        relatedEntityId: w.id,
        data: { reason: AUTO_REJECTION_REASON, autoExpired: true },
      });
    }
    this.log.log(
      `expired ${expired}/${due.length} abandoned PENDING_PAYMENT withdrawal(s) ` +
        `(cutoff=${cutoff.toISOString()}, TTL=${PENDING_PAYMENT_TTL_MINUTES}min)`,
    );
    return { expired };
  }
}
