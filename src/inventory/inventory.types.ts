import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Receipt, ReceiptStatus } from '@prisma/client';

// ---------------------------------------------------------------------------
// Errors — flow through the existing GlobalExceptionFilter unchanged.
// ---------------------------------------------------------------------------
export class ReceiptNotFoundException extends NotFoundException {
  constructor(id: string) {
    super(`Receipt not found: ${id}`);
  }
}

/**
 * Only an active, approved receipt can be withdrawn, listed, pledged or
 * lent against. The message leaves the receipt's id out: the FE shows it.
 */
export class ReceiptNotTransactableException extends ConflictException {
  constructor(_id: string, status: string, approval: string) {
    super({
      code: 'RECEIPT_NOT_ACTIVE',
      message: `The receipt is ${status} (approval ${approval}); only an active, approved receipt can be used.`,
    });
  }
}

export class InsufficientQuantityException extends BadRequestException {
  constructor(requested: string, available: string) {
    super(
      `Requested quantity ${requested} exceeds available ${available}`,
    );
  }
}

export class LedgerConflictException extends ConflictException {
  constructor(message: string) {
    super(message);
  }
}

export class InvalidStateTransitionException extends ConflictException {
  constructor(message: string) {
    super(message);
  }
}

/**
 * Receipt quantities are stored to 3 decimal places. A finer quantity would
 * be rounded independently in each child row, so children would stop
 * summing to their parent (and repeated hold/release cycles could mint
 * volume). Such quantities are refused, never rounded.
 */
export class QuantityPrecisionException extends BadRequestException {
  constructor(quantity: string, unit?: string) {
    super({
      code: 'QUANTITY_PRECISION',
      message: WHOLE_UNITS.includes(unit ?? '')
        ? `Quantity ${quantity} must be a whole number of ${unit}.`
        : `Quantity ${quantity} has more than ${QUANTITY_DECIMALS} decimal places.`,
    });
  }
}

export const QUANTITY_DECIMALS = 3;
/** Units that only come in whole numbers. */
const WHOLE_UNITS = ['BAG', 'UNIT'];

/** Ledger-level guard: positive, finite, at most 3 decimal places. */
export function assertLedgerQuantity(qty: Prisma.Decimal): void {
  if (!qty.isFinite() || qty.lte(0)) {
    throw new InsufficientQuantityException(qty.toString(), '0');
  }
  if (qty.decimalPlaces() > QUANTITY_DECIMALS) {
    throw new QuantityPrecisionException(qty.toString());
  }
}

/**
 * Service-level guard for a quantity in a commodity's unit: the ledger
 * rules, plus whole numbers for BAG and UNIT.
 */
export function assertQuantityForUnit(
  qty: Prisma.Decimal.Value,
  unit: string,
): Prisma.Decimal {
  const d = new Prisma.Decimal(qty);
  assertLedgerQuantity(d);
  if (WHOLE_UNITS.includes(unit) && !d.isInteger()) {
    throw new QuantityPrecisionException(d.toString(), unit);
  }
  return d;
}

// ---------------------------------------------------------------------------
// Shared shapes
// ---------------------------------------------------------------------------
export type HeldStatus =
  | 'HELD_WITHDRAWAL'
  | 'HELD_LOAN'
  | 'HELD_TRADE'
  | 'HELD_PLEDGE_PENDING'
  | 'HELD_LIEN';

export type ReceiptNode = Receipt;

export interface HoldResult {
  source: Receipt;
  held: Receipt;
  remainder: Receipt | null;
}

export interface SeizeResult {
  seized: Receipt;
  remainder: Receipt | null;
}

export type ReceiptGroup = 'ACTIVE' | 'LIENED' | 'CANCELLED';

const HELD: ReceiptStatus[] = [
  'HELD_WITHDRAWAL',
  'HELD_LOAN',
  'HELD_TRADE',
  'HELD_PLEDGE_PENDING',
  'HELD_LIEN',
];

const CLOSED: ReceiptStatus[] = [
  'WITHDRAWN',
  'TRADED_OUT',
  'SEIZED',
  'EXPIRED',
  'CANCELLED',
  'SPLIT',
];

/**
 * The locked filter-group contract for the Receipt Management table.
 * Active = ACTIVE; Liened = PENDING_APPROVAL | HELD_* | approval=PENDING;
 * Cancelled = terminal/closed + superseded SPLIT parents.
 */
export function deriveGroup(r: {
  status: ReceiptStatus;
  approvalStatus: 'PENDING' | 'APPROVED' | 'REJECTED';
}): ReceiptGroup {
  if (CLOSED.includes(r.status)) return 'CANCELLED';
  if (
    r.status === 'PENDING_APPROVAL' ||
    HELD.includes(r.status) ||
    r.approvalStatus === 'PENDING'
  ) {
    return 'LIENED';
  }
  return 'ACTIVE';
}

/**
 * The one stock model every position view uses (FLOW-05):
 *   available    — ACTIVE leaves: free to withdraw, trade or pledge;
 *   encumbered   — HELD_* leaves, by hold: pledge pending, lien,
 *                  withdrawal, trade, loan;
 *   in warehouse — available + encumbered: the goods physically held.
 */
export const IN_WAREHOUSE_STATUSES: ReceiptStatus[] = ['ACTIVE', ...HELD];
/** Goods pledged to a bank: awaiting its decision, or under its lien. */
export const PLEDGED_STATUSES: ReceiptStatus[] = [
  'HELD_PLEDGE_PENDING',
  'HELD_LIEN',
];

/**
 * A deposit: the root of a tree, where goods entered the warehouse. A root
 * a trade created for the buyer (EXP-06) is an acquisition, not a deposit,
 * so deposit counts and lists use this in place of `parentReceiptId: null`.
 * (Every root has a sourceTxnType; see migration 20260924140200.)
 */
export const DEPOSIT_ROOT = {
  parentReceiptId: null,
  NOT: { sourceTxnType: 'TRADE' },
} satisfies Prisma.ReceiptWhereInput;

/** status sets a group maps to — used to build list-query WHERE clauses. */
export function statusesForGroup(group: ReceiptGroup): ReceiptStatus[] {
  if (group === 'CANCELLED') return CLOSED;
  if (group === 'LIENED') return ['PENDING_APPROVAL', ...HELD];
  return ['ACTIVE'];
}

export const HELD_STATUSES = HELD;
export const CLOSED_STATUSES = CLOSED;

export const D = (v: Prisma.Decimal.Value): Prisma.Decimal =>
  new Prisma.Decimal(v);
