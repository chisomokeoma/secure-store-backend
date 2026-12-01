import { PledgeStatus, Prisma } from '@prisma/client';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import { Tx } from '../inventory/inventory.tx';

type ClosedPledgeStatus = Extract<
  PledgeStatus,
  'CANCELLED' | 'REJECTED' | 'EXPIRED'
>;

/**
 * Close a PENDING pledge and return its goods to the client, inside the
 * caller's transaction. Cancel, reject, expiry and offboarding all go
 * through here, so a pledge can only ever be closed one way: the status
 * moves only if it is still PENDING, and the held leaf is released only if
 * it is still HELD_PLEDGE_PENDING for this pledge.
 *
 * Returns false (and changes nothing) when the pledge was no longer
 * PENDING, i.e. someone else decided it first.
 */
export async function closePendingPledge(
  tx: Tx,
  ledger: InventoryLedgerService,
  pledge: { id: string; tenantId: string; heldReceiptId: string | null },
  close: {
    status: ClosedPledgeStatus;
    data?: Omit<Prisma.PledgeUncheckedUpdateManyInput, 'status'>;
    /** Extra conditions on the pledge row, e.g. "already past expiry". */
    where?: Prisma.PledgeWhereInput;
    releaseReason: string;
    actorUserId?: string;
    idempotencyKey: string;
  },
): Promise<boolean> {
  const moved = await tx.pledge.updateMany({
    where: { ...close.where, id: pledge.id, status: PledgeStatus.PENDING },
    data: { ...close.data, status: close.status },
  });
  if (moved.count === 0) return false;
  if (pledge.heldReceiptId) {
    await ledger.release(
      {
        tenantId: pledge.tenantId,
        heldReceiptId: pledge.heldReceiptId,
        expectedStatus: 'HELD_PLEDGE_PENDING',
        expectedTxnId: pledge.id,
        reason: close.releaseReason,
        actorUserId: close.actorUserId,
        idempotencyKey: close.idempotencyKey,
      },
      { tx },
    );
  }
  return true;
}

/**
 * Reject every PENDING pledge matching `where` (e.g. all of a bank's pending
 * pledges at one warehouse) and release their goods, inside the caller's
 * transaction. Used when a bank is offboarded (decision D-4): its pending
 * pledges can no longer be accepted, so the client gets the goods back at
 * once instead of waiting for them to expire.
 */
export async function rejectPendingPledges(
  tx: Tx,
  ledger: InventoryLedgerService,
  where: Prisma.PledgeWhereInput,
  reason: string,
  actorUserId?: string,
) {
  const pending = await tx.pledge.findMany({
    where: { ...where, status: PledgeStatus.PENDING },
    select: {
      id: true,
      tenantId: true,
      clientId: true,
      heldReceiptId: true,
      quantity: true,
      unit: true,
    },
    orderBy: { id: 'asc' },
  });
  const rejected: typeof pending = [];
  for (const p of pending) {
    const closed = await closePendingPledge(tx, ledger, p, {
      status: PledgeStatus.REJECTED,
      data: { decisionReason: reason, decidedAt: new Date() },
      releaseReason: reason,
      actorUserId,
      idempotencyKey: `pledge:offboard-reject:${p.id}`,
    });
    if (closed) rejected.push(p);
  }
  return rejected;
}
