import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { D } from './inventory.types';

export interface RootReconResult {
  rootReceiptId: string;
  rootQuantity: string;
  leafSum: string;
  balanced: boolean;
  gap: string;
}

@Injectable()
export class InventoryReconService {
  constructor(private readonly prisma: PrismaService) {}

  /** Σ leaves vs root.quantity for a single tree (Decimal-exact). */
  async reconcileRoot(rootReceiptId: string): Promise<RootReconResult> {
    const rows = await this.prisma.$queryRawUnsafe<
      { root_qty: string; leaf_sum: string }[]
    >(
      `WITH RECURSIVE tree AS (
         SELECT id, root_receipt_id, parent_receipt_id, quantity, is_parent
           FROM receipts WHERE id = $1
         UNION ALL
         SELECT r.id, r.root_receipt_id, r.parent_receipt_id, r.quantity, r.is_parent
           FROM receipts r JOIN tree t ON r.parent_receipt_id = t.id
       )
       SELECT (SELECT quantity::text FROM receipts WHERE id = $1) AS root_qty,
              COALESCE(SUM(quantity) FILTER (WHERE is_parent = false), 0)::text AS leaf_sum
         FROM tree`,
      rootReceiptId,
    );
    const rootQty = D(rows[0]?.root_qty ?? 0);
    const leafSum = D(rows[0]?.leaf_sum ?? 0);
    const gap = rootQty.minus(leafSum);
    return {
      rootReceiptId,
      rootQuantity: rootQty.toString(),
      leafSum: leafSum.toString(),
      balanced: gap.isZero(),
      gap: gap.toString(),
    };
  }

  /**
   * Replay-verify a tree: the genesis DEPOSIT event must anchor the root
   * quantity, and every internal node must equal Σ(direct children) — by
   * induction this proves the whole tree conserves mass.
   */
  async replayVerify(
    rootReceiptId: string,
  ): Promise<{ ok: boolean; reasons: string[] }> {
    const reasons: string[] = [];

    const root = await this.prisma.receipt.findUnique({
      where: { id: rootReceiptId },
    });
    if (!root) return { ok: false, reasons: [`root ${rootReceiptId} missing`] };
    // A tree starts with its deposit, or, for goods bought in a trade, with
    // the transfer that created the buyer's root (EXP-06).
    const genesis = await this.prisma.inventoryEvent.findFirst({
      where:
        root.sourceTxnType === 'TRADE'
          ? {
              rootReceiptId,
              fromReceiptId: rootReceiptId,
              eventType: 'OWNERSHIP_TRANSFERRED',
            }
          : { rootReceiptId, eventType: 'DEPOSIT' },
    });
    if (!genesis || !genesis.quantity.equals(root.quantity)) {
      reasons.push('genesis event missing or quantity mismatch');
    }

    const bad = await this.prisma.$queryRawUnsafe<{ id: string }[]>(
      `WITH RECURSIVE tree AS (
         SELECT id FROM receipts WHERE id = $1
         UNION ALL
         SELECT r.id FROM receipts r JOIN tree t ON r.parent_receipt_id = t.id
       )
       SELECT p.id FROM receipts p
         JOIN receipts c ON c.parent_receipt_id = p.id
        WHERE p.is_parent = true AND p.id IN (SELECT id FROM tree)
        GROUP BY p.id, p.quantity
       HAVING p.quantity <> COALESCE(SUM(c.quantity), 0)`,
      rootReceiptId,
    );
    if (bad.length)
      reasons.push(`${bad.length} parent(s) violate mass conservation`);

    return { ok: reasons.length === 0, reasons };
  }

  /**
   * Whole-DB (or per-tenant) gate on the receipt trees — the recurring audit
   * job and the Phase 1 Definition-of-Done check, expressed as a service.
   */
  async verifyAll(
    tenantId?: string,
  ): Promise<{ ok: boolean; failures: string[] }> {
    return this.runChecks(TREE_CHECKS, tenantId);
  }

  /**
   * Cross-checks the records that hold goods against the goods they hold,
   * which is exactly what a half-applied transition breaks: a live lien over
   * goods that are not held (or held in a different amount), a pending
   * pledge whose goods are free, a paid withdrawal whose goods are free, or
   * held goods that no live record can ever release.
   */
  async verifyHolders(
    tenantId?: string,
  ): Promise<{ ok: boolean; failures: string[] }> {
    return this.runChecks(HOLDER_CHECKS, tenantId);
  }

  /** Each check counts rows that break an invariant; non-zero fails. */
  private async runChecks(
    checks: ReconCheck[],
    tenantId?: string,
  ): Promise<{ ok: boolean; failures: string[] }> {
    const failures: string[] = [];
    for (const check of checks) {
      const rows = await this.prisma.$queryRawUnsafe<{ n: bigint }[]>(
        check.sql,
        tenantId ?? null,
      );
      const n = Number(rows[0]?.n ?? 0);
      if (n > 0) failures.push(`${n} ${check.label}`);
    }
    return { ok: failures.length === 0, failures };
  }
}

/** `$1` is the tenant id, or NULL for the whole database. */
const IN_SCOPE = (alias: string) =>
  `($1::text IS NULL OR ${alias}.tenant_id = $1::text)`;

interface ReconCheck {
  label: string;
  sql: string;
}

const TREE_CHECKS: ReconCheck[] = [
  {
    label: 'receipt(s) with NULL root_receipt_id',
    sql: `SELECT COUNT(*)::bigint AS n FROM receipts r
           WHERE r.root_receipt_id IS NULL AND ${IN_SCOPE('r')}`,
  },
  {
    label: 'parent(s) violate mass conservation',
    sql: `SELECT COUNT(*)::bigint AS n FROM (
            SELECT p.id FROM receipts p
              JOIN receipts c ON c.parent_receipt_id = p.id
             WHERE p.is_parent = true AND ${IN_SCOPE('p')}
             GROUP BY p.id, p.quantity
            HAVING p.quantity <> COALESCE(SUM(c.quantity), 0)
          ) x`,
  },
];

const HOLDER_CHECKS: ReconCheck[] = [
  {
    label:
      'live lien(s) whose goods are not held, or held in a different amount',
    sql: `SELECT COUNT(*)::bigint AS n FROM liens l
            LEFT JOIN receipts r ON r.id = l.receipt_id
           WHERE l.status IN ('ACTIVE', 'PARTIALLY_RELEASED') AND ${IN_SCOPE('l')}
             AND (r.id IS NULL OR r.status <> 'HELD_LIEN'
                  OR r.quantity <> l.remaining_quantity)`,
  },
  {
    label: 'pending pledge(s) whose goods are not held',
    sql: `SELECT COUNT(*)::bigint AS n FROM pledges p
            LEFT JOIN receipts r ON r.id = p.held_receipt_id
           WHERE p.status = 'PENDING' AND ${IN_SCOPE('p')}
             AND (r.id IS NULL OR r.status <> 'HELD_PLEDGE_PENDING')`,
  },
  {
    label: 'held receipt(s) that no live record can release',
    sql: `SELECT COUNT(*)::bigint AS n FROM receipts r
           WHERE r.status IN ('HELD_PLEDGE_PENDING', 'HELD_LIEN',
                              'HELD_WITHDRAWAL', 'HELD_TRADE', 'HELD_LOAN')
             AND ${IN_SCOPE('r')}
             AND NOT (
                  (r.status = 'HELD_PLEDGE_PENDING' AND EXISTS (
                     SELECT 1 FROM pledges p
                      WHERE p.held_receipt_id = r.id AND p.status = 'PENDING'))
               OR (r.status = 'HELD_LIEN' AND EXISTS (
                     SELECT 1 FROM liens l
                      WHERE l.receipt_id = r.id
                        AND l.status IN ('ACTIVE', 'PARTIALLY_RELEASED')))
               OR (r.status = 'HELD_WITHDRAWAL' AND EXISTS (
                     SELECT 1 FROM withdrawals w
                      WHERE w.receipt_id = r.id
                        AND w.status IN ('PAID_PENDING_APPROVAL', 'APPROVED')))
               OR (r.status = 'HELD_TRADE' AND EXISTS (
                     SELECT 1 FROM trades t
                      WHERE t.receipt_id = r.id
                        AND t.status IN ('LISTED', 'PENDING_SETTLEMENT')))
               OR (r.status = 'HELD_LOAN' AND EXISTS (
                     SELECT 1 FROM loans o
                      WHERE o.receipt_id = r.id
                        AND o.status IN ('PENDING', 'APPROVED', 'ACTIVE')))
             )`,
  },
  {
    label: 'paid or approved withdrawal(s) whose goods are not held',
    sql: `SELECT COUNT(*)::bigint AS n FROM withdrawals w
            LEFT JOIN receipts r ON r.id = w.receipt_id
           WHERE w.status IN ('PAID_PENDING_APPROVAL', 'APPROVED')
             AND ${IN_SCOPE('w')}
             AND (r.id IS NULL OR r.status <> 'HELD_WITHDRAWAL')`,
  },
];
