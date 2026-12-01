import { Injectable } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import {
  InventoryEvent,
  InventoryEventType,
  Prisma,
  Receipt,
  TxnType,
} from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  childNumbering,
  lockReceiptForUpdate,
  nextSuffix,
  Tx,
  withSerializableTx,
} from './inventory.tx';
import {
  assertLedgerQuantity,
  D,
  HeldStatus,
  HoldResult,
  HELD_STATUSES,
  InsufficientQuantityException,
  InvalidStateTransitionException,
  LedgerConflictException,
  ReceiptNode,
  ReceiptNotFoundException,
  ReceiptNotTransactableException,
  SeizeResult,
} from './inventory.types';

interface ActorCtx {
  tenantId: string;
  actorUserId?: string;
  idempotencyKey: string;
}

/**
 * Which held leaf the caller means to act on. `expectedStatus` stops, for
 * example, a pledge cancel from releasing a leaf that has since become a
 * lien. `expectedTxnId` (the pledge, withdrawal, trade or loan id) stops one
 * business record from releasing goods another record holds.
 */
interface HeldTarget {
  heldReceiptId: string;
  expectedStatus: HeldStatus;
  expectedTxnId?: string;
}

/**
 * Pass `tx` to run the ledger step inside the caller's transaction, so the
 * business row and the goods change together (see `withTransition`).
 * Without it each call opens its own serializable transaction.
 */
export interface LedgerTxOpts {
  tx?: Tx;
}

/** Idempotency keys are per tenant (AZ-07). */
const scopedKey = (tenantId: string, key: string) => `${tenantId}:${key}`;

@Injectable()
export class InventoryLedgerService {
  constructor(private readonly prisma: PrismaService) {}

  // -------------------------------------------------------------------------
  // Idempotency. A prior event with the same key → reconstruct its result and
  // mutate nothing. The @unique key is the hard backstop under concurrency.
  // Keys are per tenant (AZ-07): events store `<tenantId>:<key>`, and only
  // the caller's own tenant's event is ever replayed.
  // -------------------------------------------------------------------------
  private async run<T>(
    tenantId: string,
    key: string,
    tx: Tx | undefined,
    reconstruct: (db: Tx, e: InventoryEvent) => Promise<T>,
    work: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    const db = tx ?? (this.prisma as unknown as Tx);
    const prior = await this.priorEvent(db, tenantId, key);
    if (prior) return reconstruct(db, prior);
    if (tx) return work(tx);
    try {
      return await withSerializableTx(this.prisma, work);
    } catch (e) {
      if (
        e instanceof Prisma.PrismaClientKnownRequestError &&
        e.code === 'P2002'
      ) {
        const ev = await this.priorEvent(db, tenantId, key);
        if (ev) return reconstruct(db, ev);
      }
      throw e;
    }
  }

  /**
   * The event an earlier call with this key recorded in this tenant: under
   * the tenant-scoped key, or the bare key that events recorded before
   * scoping carry.
   */
  private priorEvent(db: Tx, tenantId: string, key: string) {
    return db.inventoryEvent.findFirst({
      where: {
        tenantId,
        idempotencyKey: { in: [scopedKey(tenantId, key), key] },
      },
    });
  }

  private async loadOrThrow(
    tx: Tx,
    id: string,
    tenantId: string,
  ): Promise<Receipt> {
    const r = await tx.receipt.findFirst({ where: { id, tenantId } });
    if (!r) throw new ReceiptNotFoundException(id);
    return r;
  }

  private byEvent = (db: Tx, e: InventoryEvent): Promise<Receipt[]> =>
    db.receipt.findMany({ where: { sourceEventId: e.id } });

  private affected = (db: Tx, e: InventoryEvent): Promise<Receipt> =>
    this.loadOrThrow(db, e.fromReceiptId as string, e.tenantId);

  /** Lock + load a held leaf and check it is the one the caller means. */
  private async lockHeld(
    tx: Tx,
    tenantId: string,
    target: HeldTarget,
  ): Promise<Receipt> {
    await lockReceiptForUpdate(tx, target.heldReceiptId, tenantId);
    const r = await this.loadOrThrow(tx, target.heldReceiptId, tenantId);
    if (r.status !== target.expectedStatus) {
      throw new InvalidStateTransitionException(
        `Receipt ${r.id} is ${r.status}, expected ${target.expectedStatus}`,
      );
    }
    if (
      target.expectedTxnId &&
      r.sourceTxnId &&
      r.sourceTxnId !== target.expectedTxnId
    ) {
      throw new InvalidStateTransitionException(
        `Receipt ${r.id} is held by another transaction`,
      );
    }
    return r;
  }

  /**
   * Children must add up to their parent exactly. Quantities are limited to
   * the column's 3 decimal places, so this holds by construction; checking
   * the stored rows catches anything that would otherwise be rounded away.
   */
  private assertConserved(
    parent: Receipt,
    children: Array<Receipt | null>,
  ): void {
    const sum = children.reduce(
      (acc, c) => (c ? acc.plus(c.quantity) : acc),
      D(0),
    );
    if (!sum.equals(parent.quantity)) {
      throw new LedgerConflictException(
        `Split of ${parent.id} does not conserve quantity (${parent.quantity.toString()} → ${sum.toString()})`,
      );
    }
  }

  /** Split a locked source into a primary child + optional ACTIVE remainder. */
  private async partition(
    tx: Tx,
    source: Receipt,
    primaryQty: Prisma.Decimal,
    primary: {
      status: Receipt['status'];
      approvalStatus: Receipt['approvalStatus'];
      clientId: string;
      sourceTxnType: TxnType | null;
      sourceTxnId: string | null;
    },
    eventId: string,
  ): Promise<{ primary: Receipt; remainder: Receipt | null }> {
    const { base, taken } = await childNumbering(tx, source.rootReceiptId);

    const primarySuffix = nextSuffix(taken);
    const primaryRow = await tx.receipt.create({
      data: {
        receiptNumber: `${base}-${primarySuffix}`,
        status: primary.status,
        tenantId: source.tenantId,
        commodityId: source.commodityId,
        quantity: primaryQty,
        grade: source.grade,
        warehouseId: source.warehouseId,
        clientId: primary.clientId,
        approvalStatus: primary.approvalStatus,
        parentReceiptId: source.id,
        rootReceiptId: source.rootReceiptId,
        sourceTxnType: primary.sourceTxnType,
        sourceTxnId: primary.sourceTxnId,
        sourceEventId: eventId,
        dateOfDeposit: source.dateOfDeposit,
        expiryDate: source.expiryDate,
      },
    });

    let remainder: Receipt | null = null;
    const remQty = source.quantity.minus(primaryQty);
    if (remQty.gt(0)) {
      const remSuffix = nextSuffix([...taken, primarySuffix]);
      remainder = await tx.receipt.create({
        data: {
          receiptNumber: `${base}-${remSuffix}`,
          status: 'ACTIVE',
          tenantId: source.tenantId,
          commodityId: source.commodityId,
          quantity: remQty,
          grade: source.grade,
          warehouseId: source.warehouseId,
          clientId: source.clientId,
          approvalStatus: 'APPROVED',
          parentReceiptId: source.id,
          rootReceiptId: source.rootReceiptId,
          sourceEventId: eventId,
          dateOfDeposit: source.dateOfDeposit,
          expiryDate: source.expiryDate,
        },
      });
    }
    this.assertConserved(source, [primaryRow, remainder]);

    await tx.receipt.update({
      where: { id: source.id },
      data: { status: 'SPLIT', isParent: true, supersededAt: new Date() },
    });

    return { primary: primaryRow, remainder };
  }

  private event(
    tx: Tx,
    data: {
      tenantId: string;
      rootReceiptId: string;
      fromReceiptId: string;
      eventType: InventoryEventType;
      quantity: Prisma.Decimal;
      txnType?: TxnType | null;
      txnId?: string | null;
      actorUserId?: string | null;
      idempotencyKey: string;
      reversalOfEventId?: string | null;
      metadata?: Prisma.InputJsonValue;
    },
  ) {
    return tx.inventoryEvent.create({
      data: {
        id: randomUUID(),
        tenantId: data.tenantId,
        rootReceiptId: data.rootReceiptId,
        fromReceiptId: data.fromReceiptId,
        eventType: data.eventType,
        txnType: data.txnType ?? null,
        txnId: data.txnId ?? null,
        quantity: data.quantity,
        actorUserId: data.actorUserId ?? null,
        idempotencyKey: scopedKey(data.tenantId, data.idempotencyKey),
        reversalOfEventId: data.reversalOfEventId ?? null,
        metadata: data.metadata,
      },
    });
  }

  // -------------------------------------------------------------------------
  // deposit — mint a root (manager-created, awaiting approval)
  // -------------------------------------------------------------------------
  async deposit(
    input: {
      tenantId: string;
      clientId: string;
      commodityId: string;
      warehouseId: string;
      quantity: Prisma.Decimal.Value;
      grade?: string | null;
      dateOfDeposit: Date;
      expiryDate?: Date | null;
      receiptNumber?: string;
      actorUserId?: string;
      idempotencyKey: string;
      gradingScores?: Prisma.InputJsonValue;
    },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    const qty = D(input.quantity);
    assertLedgerQuantity(qty);
    return this.run(
      input.tenantId,
      input.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        const id = randomUUID();
        const number =
          input.receiptNumber ??
          `WR-${new Date().getFullYear()}-${id.slice(0, 8).toUpperCase()}`;

        await tx.receipt.create({
          data: {
            id,
            receiptNumber: number,
            status: 'PENDING_APPROVAL',
            tenantId: input.tenantId,
            commodityId: input.commodityId,
            quantity: qty,
            grade: input.grade ?? null,
            warehouseId: input.warehouseId,
            clientId: input.clientId,
            approvalStatus: 'PENDING',
            gradingScores: input.gradingScores,
            parentReceiptId: null,
            rootReceiptId: id,
            sourceTxnType: 'DEPOSIT',
            dateOfDeposit: input.dateOfDeposit,
            expiryDate: input.expiryDate ?? null,
          },
        });

        const ev = await this.event(tx, {
          tenantId: input.tenantId,
          rootReceiptId: id,
          fromReceiptId: id,
          eventType: 'DEPOSIT',
          quantity: qty,
          txnType: 'DEPOSIT',
          actorUserId: input.actorUserId,
          idempotencyKey: input.idempotencyKey,
        });

        return tx.receipt.update({
          where: { id },
          data: { sourceEventId: ev.id },
        });
      },
    );
  }

  // -------------------------------------------------------------------------
  // deposit approval lifecycle (status-only on the root)
  // -------------------------------------------------------------------------
  async approveReceipt(
    args: {
      tenantId: string;
      receiptId: string;
      actorUserId: string;
      idempotencyKey: string;
      computedGrade?: string;
      gradingScores?: Prisma.InputJsonValue;
    },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        await lockReceiptForUpdate(tx, args.receiptId, args.tenantId);
        const r = await this.loadOrThrow(tx, args.receiptId, args.tenantId);
        if (r.status !== 'PENDING_APPROVAL') {
          throw new InvalidStateTransitionException(
            `Receipt ${r.id} is not PENDING_APPROVAL (status=${r.status})`,
          );
        }
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'APPROVED',
          quantity: r.quantity,
          txnType: 'DEPOSIT',
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: {
            status: 'ACTIVE',
            approvalStatus: 'APPROVED',
            approvedById: args.actorUserId,
            approvedAt: new Date(),
            computedGrade: args.computedGrade ?? r.computedGrade,
            gradingScores: args.gradingScores ?? r.gradingScores ?? undefined,
          },
        });
      },
    );
  }

  async rejectReceipt(
    args: {
      tenantId: string;
      receiptId: string;
      actorUserId: string;
      reason: string;
      idempotencyKey: string;
    },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        await lockReceiptForUpdate(tx, args.receiptId, args.tenantId);
        const r = await this.loadOrThrow(tx, args.receiptId, args.tenantId);
        if (r.status !== 'PENDING_APPROVAL') {
          throw new InvalidStateTransitionException(
            `Receipt ${r.id} is not PENDING_APPROVAL (status=${r.status})`,
          );
        }
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'REJECTED',
          quantity: r.quantity,
          txnType: 'DEPOSIT',
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
          metadata: { reason: args.reason },
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: {
            status: 'CANCELLED',
            approvalStatus: 'REJECTED',
            rejectionReason: args.reason,
            approvedById: args.actorUserId,
            approvedAt: new Date(),
          },
        });
      },
    );
  }

  // -------------------------------------------------------------------------
  // hold — the request-time partition (only contended path)
  // -------------------------------------------------------------------------
  async hold(
    input: {
      tenantId: string;
      sourceReceiptId: string;
      quantity: Prisma.Decimal.Value;
      heldStatus: HeldStatus;
      txnType: TxnType;
      txnId: string;
      actorUserId?: string;
      idempotencyKey: string;
      metadata?: Prisma.InputJsonValue;
    },
    opts: LedgerTxOpts = {},
  ): Promise<HoldResult> {
    const qty = D(input.quantity);
    assertLedgerQuantity(qty);
    return this.run(
      input.tenantId,
      input.idempotencyKey,
      opts.tx,
      async (db, e) => {
        const kids = await this.byEvent(db, e);
        const held = kids.find((k) =>
          (HELD_STATUSES as string[]).includes(k.status),
        );
        const remainder = kids.find((k) => k.status === 'ACTIVE') ?? null;
        return {
          source: await this.affected(db, e),
          held: held as Receipt,
          remainder,
        };
      },
      async (tx) => {
        await lockReceiptForUpdate(tx, input.sourceReceiptId, input.tenantId);
        const src = await this.loadOrThrow(
          tx,
          input.sourceReceiptId,
          input.tenantId,
        );
        if (src.status !== 'ACTIVE' || src.approvalStatus !== 'APPROVED') {
          throw new ReceiptNotTransactableException(
            src.id,
            src.status,
            src.approvalStatus,
          );
        }
        if (src.isParent) {
          throw new ReceiptNotTransactableException(
            src.id,
            'SPLIT',
            src.approvalStatus,
          );
        }
        if (qty.gt(src.quantity)) {
          throw new InsufficientQuantityException(
            qty.toString(),
            src.quantity.toString(),
          );
        }

        const ev = await this.event(tx, {
          tenantId: input.tenantId,
          rootReceiptId: src.rootReceiptId,
          fromReceiptId: src.id,
          eventType: 'HOLD_PLACED',
          quantity: qty,
          txnType: input.txnType,
          txnId: input.txnId,
          actorUserId: input.actorUserId,
          idempotencyKey: input.idempotencyKey,
          metadata: input.metadata,
        });

        const { primary, remainder } = await this.partition(
          tx,
          src,
          qty,
          {
            status: input.heldStatus,
            approvalStatus: 'PENDING',
            clientId: src.clientId,
            sourceTxnType: input.txnType,
            sourceTxnId: input.txnId,
          },
          ev.id,
        );

        return {
          source: { ...src, status: 'SPLIT', isParent: true },
          held: primary,
          remainder,
        };
      },
    );
  }

  // -------------------------------------------------------------------------
  // status-only transitions on a held node
  // -------------------------------------------------------------------------
  async approveHold(
    args: ActorCtx & HeldTarget,
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        const r = await this.lockHeld(tx, args.tenantId, args);
        if (r.approvalStatus !== 'PENDING') {
          throw new InvalidStateTransitionException(
            `Hold ${r.id} is not awaiting approval (approval=${r.approvalStatus})`,
          );
        }
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'APPROVED',
          quantity: r.quantity,
          txnType: r.sourceTxnType,
          txnId: r.sourceTxnId,
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: {
            approvalStatus: 'APPROVED',
            approvedById: args.actorUserId,
            approvedAt: new Date(),
          },
        });
      },
    );
  }

  async release(
    args: ActorCtx & HeldTarget & { reason?: string },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        const r = await this.lockHeld(tx, args.tenantId, args);
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'HOLD_RELEASED',
          quantity: r.quantity,
          txnType: r.sourceTxnType,
          txnId: r.sourceTxnId,
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
          reversalOfEventId: r.sourceEventId,
          metadata: args.reason ? { reason: args.reason } : undefined,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: { status: 'ACTIVE', approvalStatus: 'APPROVED' },
        });
      },
    );
  }

  async consume(
    args: ActorCtx & HeldTarget,
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        const r = await this.lockHeld(tx, args.tenantId, args);
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'CONSUMED',
          quantity: r.quantity,
          txnType: r.sourceTxnType,
          txnId: r.sourceTxnId,
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: { status: 'WITHDRAWN' },
        });
      },
    );
  }

  // -------------------------------------------------------------------------
  // releasePartial — collateral flow (partial lien release).
  //
  // Splits a HELD_LIEN leaf into (a) an ACTIVE child of `releaseQuantity`
  // that returns to the client's available pool, and (b) a HELD_LIEN
  // child carrying the still-liened remainder. Source is marked SPLIT.
  //
  // Note: existing `partition()` helper hardcodes remainder as ACTIVE, so
  // for this case we inline the split logic (both children are non-ACTIVE:
  // the primary is ACTIVE, the remainder must stay HELD_LIEN).
  //
  // Callers use this only when the release is smaller than the held leaf;
  // full-release is done via the simpler `release()` method above.
  // -------------------------------------------------------------------------
  async releasePartial(
    input: {
      tenantId: string;
      heldReceiptId: string;
      releaseQuantity: Prisma.Decimal.Value;
      // ReleaseRequest id for the audit trail's txnId.
      releaseRequestId: string;
      /** The pledge that created the lien; checked against the leaf. */
      expectedTxnId?: string;
      actorUserId?: string;
      idempotencyKey: string;
      metadata?: Prisma.InputJsonValue;
    },
    opts: LedgerTxOpts = {},
  ): Promise<{ released: Receipt; remainingHeld: Receipt }> {
    const releaseQty = D(input.releaseQuantity);
    assertLedgerQuantity(releaseQty);
    return this.run(
      input.tenantId,
      input.idempotencyKey,
      opts.tx,
      async (db, e) => {
        const kids = await this.byEvent(db, e);
        const released = kids.find((k) => k.status === 'ACTIVE');
        const remainingHeld = kids.find((k) => k.status === 'HELD_LIEN');
        return {
          released: released as Receipt,
          remainingHeld: remainingHeld as Receipt,
        };
      },
      async (tx) => {
        const src = await this.lockHeld(tx, input.tenantId, {
          heldReceiptId: input.heldReceiptId,
          expectedStatus: 'HELD_LIEN',
          expectedTxnId: input.expectedTxnId,
        });
        if (releaseQty.gte(src.quantity)) {
          throw new InsufficientQuantityException(
            releaseQty.toString(),
            src.quantity.toString(),
          );
        }

        const ev = await this.event(tx, {
          tenantId: input.tenantId,
          rootReceiptId: src.rootReceiptId,
          fromReceiptId: src.id,
          eventType: 'HOLD_RELEASED',
          quantity: releaseQty,
          txnType: 'PLEDGE',
          txnId: input.releaseRequestId,
          actorUserId: input.actorUserId,
          idempotencyKey: input.idempotencyKey,
          metadata: input.metadata,
        });

        // Manual two-child split. Primary = ACTIVE (released), remainder
        // = HELD_LIEN (stays locked). Both inherit provenance from src.
        const { base, taken } = await childNumbering(tx, src.rootReceiptId);
        const primarySuffix = nextSuffix(taken);
        const released = await tx.receipt.create({
          data: {
            receiptNumber: `${base}-${primarySuffix}`,
            status: 'ACTIVE',
            tenantId: src.tenantId,
            commodityId: src.commodityId,
            quantity: releaseQty,
            grade: src.grade,
            warehouseId: src.warehouseId,
            clientId: src.clientId,
            approvalStatus: 'APPROVED',
            parentReceiptId: src.id,
            rootReceiptId: src.rootReceiptId,
            sourceEventId: ev.id,
            dateOfDeposit: src.dateOfDeposit,
            expiryDate: src.expiryDate,
          },
        });
        const remSuffix = nextSuffix([...taken, primarySuffix]);
        const remainingHeld = await tx.receipt.create({
          data: {
            receiptNumber: `${base}-${remSuffix}`,
            status: 'HELD_LIEN',
            tenantId: src.tenantId,
            commodityId: src.commodityId,
            quantity: src.quantity.minus(releaseQty),
            grade: src.grade,
            warehouseId: src.warehouseId,
            clientId: src.clientId,
            // Match the source's approval — HELD_LIEN inherits APPROVED
            // (the pledge acceptance approved it).
            approvalStatus: src.approvalStatus,
            parentReceiptId: src.id,
            rootReceiptId: src.rootReceiptId,
            sourceEventId: ev.id,
            sourceTxnType: src.sourceTxnType,
            sourceTxnId: src.sourceTxnId,
            dateOfDeposit: src.dateOfDeposit,
            expiryDate: src.expiryDate,
          },
        });
        this.assertConserved(src, [released, remainingHeld]);
        await tx.receipt.update({
          where: { id: src.id },
          data: {
            status: 'SPLIT',
            isParent: true,
            supersededAt: new Date(),
          },
        });
        return { released, remainingHeld };
      },
    );
  }

  // -------------------------------------------------------------------------
  // transitionPledgeToLien — collateral flow.
  //
  // When a financier accepts a pledge, the child receipt already held in
  // HELD_PLEDGE_PENDING flips to HELD_LIEN. Same leaf, same quantity, same
  // parent — just a status transition. No new child receipts, no split,
  // no volume change.
  //
  // We record it as a distinct InventoryEvent (type=PLEDGE_ACCEPTED) so
  // the audit trail can distinguish "pending pledge accepted" from a fresh
  // HOLD_PLACED (which would imply a new hold on new volume). Idempotent
  // on the caller's idempotency key.
  // -------------------------------------------------------------------------
  async transitionPledgeToLien(
    input: {
      tenantId: string;
      heldReceiptId: string;
      // Pledge id — recorded on the event's txnId so an audit query "which
      // event flipped this leaf to lien?" resolves back to the pledge row.
      pledgeId: string;
      actorUserId?: string;
      idempotencyKey: string;
      metadata?: Prisma.InputJsonValue;
    },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      input.tenantId,
      input.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        const r = await this.lockHeld(tx, input.tenantId, {
          heldReceiptId: input.heldReceiptId,
          expectedStatus: 'HELD_PLEDGE_PENDING',
          expectedTxnId: input.pledgeId,
        });
        await this.event(tx, {
          tenantId: input.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'PLEDGE_ACCEPTED',
          quantity: r.quantity,
          txnType: 'PLEDGE',
          txnId: input.pledgeId,
          actorUserId: input.actorUserId,
          idempotencyKey: input.idempotencyKey,
          metadata: input.metadata,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: { status: 'HELD_LIEN' },
        });
      },
    );
  }

  // -------------------------------------------------------------------------
  // seize — loan default. FULL = status-only + ownership; PARTIAL = split.
  // -------------------------------------------------------------------------
  async seize(
    input: {
      tenantId: string;
      heldLoanReceiptId: string;
      financierUserId: string;
      actorUserId?: string;
      idempotencyKey: string;
      partialQuantity?: Prisma.Decimal.Value;
    },
    opts: LedgerTxOpts = {},
  ): Promise<SeizeResult> {
    const partial =
      input.partialQuantity !== undefined ? D(input.partialQuantity) : null;
    if (partial) assertLedgerQuantity(partial);
    return this.run(
      input.tenantId,
      input.idempotencyKey,
      opts.tx,
      async (db, e) => {
        const kids = await this.byEvent(db, e);
        if (kids.length) {
          return {
            seized: kids.find((k) => k.status === 'SEIZED') as Receipt,
            remainder: kids.find((k) => k.status === 'ACTIVE') ?? null,
          };
        }
        return { seized: await this.affected(db, e), remainder: null };
      },
      async (tx) => {
        const r = await this.lockHeld(tx, input.tenantId, {
          heldReceiptId: input.heldLoanReceiptId,
          expectedStatus: 'HELD_LOAN',
        });

        const ev = await this.event(tx, {
          tenantId: input.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'SEIZED',
          quantity: r.quantity,
          txnType: 'LOAN',
          txnId: r.sourceTxnId,
          actorUserId: input.actorUserId,
          idempotencyKey: input.idempotencyKey,
          metadata: { financierUserId: input.financierUserId },
        });

        if (partial) {
          if (partial.gte(r.quantity)) {
            throw new InsufficientQuantityException(
              partial.toString(),
              r.quantity.toString(),
            );
          }
          const { primary, remainder } = await this.partition(
            tx,
            r,
            partial,
            {
              status: 'SEIZED',
              approvalStatus: 'APPROVED',
              clientId: input.financierUserId,
              sourceTxnType: 'LOAN',
              sourceTxnId: r.sourceTxnId,
            },
            ev.id,
          );
          return { seized: primary, remainder };
        }

        const seized = await tx.receipt.update({
          where: { id: r.id },
          data: { status: 'SEIZED', clientId: input.financierUserId },
        });
        return { seized, remainder: null };
      },
    );
  }

  // -------------------------------------------------------------------------
  // transferToNewOwner — settle a held receipt to a buyer (EXP-06, decision
  // D-9). The sold leaf closes as TRADED_OUT in the seller's tree, and the
  // buyer gets a new root of their own carrying the goods' admission
  // details. Each tree keeps one owner, so neither party sees the other's
  // history or later activity on the goods. The new root records the trade
  // as its source (sourceTxnType TRADE), which keeps it out of deposit
  // counts, and its genesis event names the sold receipt.
  // -------------------------------------------------------------------------
  async transferToNewOwner(
    args: ActorCtx &
      HeldTarget & {
        newOwnerId: string;
        txnType: TxnType;
        txnId: string;
      },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.mintedFor(db, e),
      async (tx) => {
        const sold = await this.lockHeld(tx, args.tenantId, args);
        const origin = await tx.receipt.findUniqueOrThrow({
          where: { id: sold.rootReceiptId },
        });

        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: sold.rootReceiptId,
          fromReceiptId: sold.id,
          eventType: 'OWNERSHIP_TRANSFERRED',
          quantity: sold.quantity,
          txnType: args.txnType,
          txnId: args.txnId,
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
        });
        await tx.receipt.update({
          where: { id: sold.id },
          data: { status: 'TRADED_OUT' },
        });

        const id = randomUUID();
        await tx.receipt.create({
          data: {
            id,
            receiptNumber: `WR-${new Date().getFullYear()}-${id.slice(0, 8).toUpperCase()}`,
            status: 'ACTIVE',
            approvalStatus: 'APPROVED',
            tenantId: args.tenantId,
            commodityId: sold.commodityId,
            warehouseId: sold.warehouseId,
            clientId: args.newOwnerId,
            quantity: sold.quantity,
            grade: sold.grade,
            computedGrade: origin.computedGrade,
            gradingScores: origin.gradingScores ?? undefined,
            approvedAt: origin.approvedAt,
            approvedById: origin.approvedById,
            parentReceiptId: null,
            rootReceiptId: id,
            sourceTxnType: args.txnType,
            sourceTxnId: args.txnId,
            dateOfDeposit: sold.dateOfDeposit,
            expiryDate: sold.expiryDate,
          },
        });
        const genesis = await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: id,
          fromReceiptId: id,
          eventType: 'OWNERSHIP_TRANSFERRED',
          quantity: sold.quantity,
          txnType: args.txnType,
          txnId: args.txnId,
          actorUserId: args.actorUserId,
          idempotencyKey: `${args.idempotencyKey}:mint`,
          metadata: {
            fromReceiptId: sold.id,
            fromReceiptNumber: sold.receiptNumber,
          },
        });
        return tx.receipt.update({
          where: { id },
          data: { sourceEventId: genesis.id },
        });
      },
    );
  }

  /** The root a transferToNewOwner call minted, found from its event. */
  private mintedFor = (db: Tx, e: InventoryEvent): Promise<Receipt> =>
    db.receipt.findFirstOrThrow({
      where: {
        tenantId: e.tenantId,
        parentReceiptId: null,
        sourceTxnType: e.txnType,
        sourceTxnId: e.txnId,
      },
    });

  // -------------------------------------------------------------------------
  // expire — only ACTIVE leaves; held nodes are exempt
  // -------------------------------------------------------------------------
  async expire(
    args: ActorCtx & { receiptId: string },
    opts: LedgerTxOpts = {},
  ): Promise<ReceiptNode> {
    return this.run(
      args.tenantId,
      args.idempotencyKey,
      opts.tx,
      (db, e) => this.affected(db, e),
      async (tx) => {
        await lockReceiptForUpdate(tx, args.receiptId, args.tenantId);
        const r = await this.loadOrThrow(tx, args.receiptId, args.tenantId);
        if (r.status !== 'ACTIVE') {
          throw new InvalidStateTransitionException(
            `Only ACTIVE leaves expire (receipt ${r.id} status=${r.status})`,
          );
        }
        await this.event(tx, {
          tenantId: args.tenantId,
          rootReceiptId: r.rootReceiptId,
          fromReceiptId: r.id,
          eventType: 'EXPIRED',
          quantity: r.quantity,
          actorUserId: args.actorUserId,
          idempotencyKey: args.idempotencyKey,
        });
        return tx.receipt.update({
          where: { id: r.id },
          data: { status: 'EXPIRED' },
        });
      },
    );
  }
}
