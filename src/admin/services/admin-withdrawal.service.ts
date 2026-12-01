import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { USER_SUMMARY_SELECT } from '../../common/projections';
import { WithdrawalsService } from '../../withdrawals/withdrawals.service';
import { WithdrawalStatus } from '@prisma/client';
import { toNum } from '../../common/decimal';

/**
 * Tenant-admin approve/reject of withdrawals. Delegates to the ledger-wired
 * WithdrawalsService so the receipt tree (HELD_WITHDRAWAL → ACTIVE / consumed)
 * AND the InventoryEvent log stay in sync — no more silent drift between
 * withdrawal.status and the tree.
 */
@Injectable()
export class AdminWithdrawalService {
  constructor(
    private prisma: PrismaService,
    private withdrawals: WithdrawalsService,
  ) {}

  approveWithdrawal(tenantId: string, withdrawalId: string, adminId: string) {
    return this.withdrawals.approveWithdrawal(tenantId, withdrawalId, adminId);
  }

  rejectWithdrawal(
    tenantId: string,
    withdrawalId: string,
    adminId: string,
    reason: string,
  ) {
    return this.withdrawals.rejectWithdrawal(
      tenantId,
      withdrawalId,
      adminId,
      reason,
    );
  }

  async getPendingWithdrawals(tenantId: string) {
    const rows = await this.prisma.withdrawal.findMany({
      where: {
        tenantId,
        status: WithdrawalStatus.PAID_PENDING_APPROVAL,
      },
      include: {
        receipt: { include: { commodity: true } },
        client: { select: USER_SUMMARY_SELECT },
      },
    });
    // Amounts as numbers, as before (DATA-01).
    return rows.map((w) => ({
      ...w,
      quantity: toNum(w.quantity),
      storageFee: toNum(w.storageFee),
      handlingFee: toNum(w.handlingFee),
      totalFee: toNum(w.totalFee),
      paidAmount: toNum(w.paidAmount),
      lateFee: toNum(w.lateFee),
    }));
  }
}
