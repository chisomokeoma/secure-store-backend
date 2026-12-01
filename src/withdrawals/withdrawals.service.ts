import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, WithdrawalStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WAREHOUSE_PUBLIC_SELECT } from '../common/projections';
import { toNum } from '../common/decimal';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import {
  assertQuantityForUnit,
  ReceiptNotTransactableException,
} from '../inventory/inventory.types';
import {
  lockReceiptForUpdate,
  withSerializableTx,
  withTransition,
} from '../inventory/inventory.tx';
import {
  endOfPlannedDay,
  FeeTerms,
  feeTermsOf,
  measureOf,
  StorageFeesService,
} from '../storage-fees/storage-fees.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PaymentSettingsService } from '../payment-settings/payment-settings.service';
import { SecurityService } from '../security/security.service';
import { onBehalfBinding } from '../security/otp-binding';
import {
  CalculateWithdrawalDto,
  CreateWithdrawalDto,
  EditWithdrawalDto,
} from './dto/withdrawals.dto';
import { AccessScope, heldRowScope, ownRowScope } from '../common/access-scope';
import { pageParams } from '../common/pagination';

/**
 * The planned date must be today or later. A day of slack keeps a client
 * ahead of UTC from being refused their own "today".
 */
function assertPlannedDateAhead(plannedDate: Date) {
  if (
    Number.isNaN(plannedDate.getTime()) ||
    endOfPlannedDay(plannedDate).getTime() < Date.now() - 86_400_000
  ) {
    throw new BadRequestException('plannedDate must be today or later.');
  }
}

/** A person as `{ id, name }`, for the actors on a withdrawal (AUD-01). */
const actorSelect = {
  select: { id: true, firstName: true, lastName: true },
} as const;
function actor(u: { id: string; firstName: string; lastName: string } | null) {
  return u ? { id: u.id, name: `${u.firstName} ${u.lastName}` } : null;
}

// How long a PENDING_PAYMENT withdrawal "reserves" quantity against its
// source receipt before we treat it as abandoned. Past this, the lazy
// availability calculation in `availableForWithdrawal` ignores the row —
// so an abandoned flow doesn't trap inventory forever, but the next
// person trying to confirm payment against that abandoned row will
// correctly fail at hold time if someone else won the race.
export const PENDING_PAYMENT_TTL_MINUTES = 30;

@Injectable()
export class WithdrawalsService {
  constructor(
    private prisma: PrismaService,
    private ledger: InventoryLedgerService,
    private storageFees: StorageFeesService,
    private notifications: NotificationsService,
    private security: SecurityService,
    private paymentSettings: PaymentSettingsService,
  ) {}

  async getWithdrawals(
    tenantId: string,
    filters: { status?: string; page?: string; limit?: string; search?: string },
    scope: AccessScope,
  ) {
    // Bounded: at most 100 a page, and no NaN or negative values (R-09).
    const { page, limit, skip } = pageParams(filters.page, filters.limit, 10);

    const where: any = { tenantId, ...heldRowScope(scope) };
    if (filters.status) where.status = filters.status as WithdrawalStatus;
    if (filters.search) {
      where.OR = [
        { reference: { contains: filters.search, mode: 'insensitive' } },
        {
          receipt: {
            receiptNumber: { contains: filters.search, mode: 'insensitive' },
          },
        },
        {
          receipt: {
            commodity: { name: { contains: filters.search, mode: 'insensitive' } },
          },
        },
      ];
    }

    const [withdrawals, total] = await Promise.all([
      this.prisma.withdrawal.findMany({
        where,
        include: { receipt: { include: { commodity: true } } },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.withdrawal.count({ where }),
    ]);

    return {
      data: withdrawals.map((w) => ({
        id: w.id,
        reference: w.reference,
        receiptNumber: w.receipt.receiptNumber,
        commodity: w.receipt.commodity.name,
        quantity: toNum(w.quantity),
        status: w.status,
        createdAt: w.createdAt,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /** Only APPROVED, ACTIVE leaves are selectable (the locked rule). */
  async getEligibleReceipts(
    tenantId: string,
    clientId: string,
    warehouseIds?: string[],
    commodityId?: string,
  ) {
    const receipts = await this.prisma.receipt.findMany({
      where: {
        tenantId,
        clientId,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        isParent: false,
        ...(warehouseIds ? { warehouseId: { in: warehouseIds } } : {}),
        ...(commodityId ? { commodityId } : {}),
      },
      include: {
        commodity: true,
        warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
      },
    });

    return receipts.map((r) => ({
      id: r.id,
      receiptNumber: r.receiptNumber,
      commodity: r.commodity.name,
      availableQuantity: Number(r.quantity),
      warehouse: r.warehouse.name,
      unit: r.commodity.unitOfMeasure,
    }));
  }

  /**
   * Hydrates the withdrawal-request form on the client side. SOFT on the
   * policy lookup: if no `StorageFeePolicy` resolves for the receipt's
   * (warehouse, commodity), we return `policy: null` and `storageFeePerUnit: 0`
   * so the form can still render the receipt details and the user can begin
   * filling it in. The hard error is reserved for `/calculate` and the actual
   * `createWithdrawalRequest` submit — that's where missing policy *must*
   * stop the flow.
   *
   * `storageFeePerUnit` is preserved as a top-level field for FE backward
   * compatibility (some screens still read it directly). Going forward
   * consumers should prefer the structured `policy` block — it carries the
   * fee type, billing cadence, grace, late penalty, and scope so the FE can
   * render "₦450 per MT per day · billed daily" without guessing.
   */
  async getReceiptPrefill(
    tenantId: string,
    receiptId: string,
    scope: AccessScope,
  ) {
    const r = await this.prisma.receipt.findFirst({
      where: {
        id: receiptId,
        tenantId,
        ...ownRowScope(scope),
      },
      include: {
        warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
        commodity: true,
      },
    });
    if (!r) throw new NotFoundException('Receipt not found');

    // Soft policy resolve — the resolver throws on miss, but we want the
    // prefill to succeed either way so the user sees the receipt details.
    let policy = null as Awaited<
      ReturnType<typeof this.storageFees.resolvePolicy>
    > | null;
    try {
      policy = await this.storageFees.resolvePolicy(
        tenantId,
        r.warehouseId,
        r.commodityId,
      );
    } catch {
      // No active policy found — leave `policy` null and let the FE prompt
      // the admin (or just show a "fee TBD" hint). `/calculate` will hard-fail
      // when the user actually tries to commit.
    }

    return {
      maxQuantity: Number(r.quantity),
      // Legacy field — same shape as before. Now sourced from the resolved
      // policy's `rate`; falls back to 0 when no policy is configured (was
      // a hardcoded `15` previously — a misleading placeholder).
      storageFeePerUnit: policy?.rate ?? 0,
      receiptDetails: {
        receiptNumber: r.receiptNumber,
        commodity: r.commodity.name,
        unit: r.commodity.unitOfMeasure,
        grade: r.grade || 'Standard',
        warehouseLocation: r.warehouse.location,
        dateOfDeposit: r.dateOfDeposit,
        expiryDate: r.expiryDate,
      },
      policy: policy
        ? {
            id: policy.id,
            feeType: policy.feeType,
            rate: policy.rate,
            billingFrequency: policy.billingFrequency,
            gracePeriodDays: policy.gracePeriodDays,
            latePenaltyPct: policy.latePenaltyPct,
            currency: policy.currency,
            scope: policy.warehouseId
              ? policy.commodityId
                ? 'warehouse+commodity'
                : 'warehouse'
              : policy.commodityId
                ? 'commodity'
                : 'tenant-default',
          }
        : null,
    };
  }

  /**
   * Live fee quote for the withdrawal-review screen. Uses the SAME resolver
   * + scorer that `createWithdrawalRequest` and `completeWithdrawal` use, so
   * the number the client sees here is the number they'll be billed at
   * dispatch (modulo extra days of storage accruing in between).
   *
   * If no policy resolves for the (warehouse, commodity) combination via
   * the standard fallback chain (warehouse+commodity → warehouse → commodity
   * → tenant-default), this throws 400 with a clear admin nudge — same
   * error the create endpoint would throw.
   */
  async calculateWithdrawal(
    tenantId: string,
    dto: CalculateWithdrawalDto,
    scope: AccessScope,
  ) {
    if (dto.quantity <= 0) {
      throw new BadRequestException('Quantity must be greater than zero');
    }

    // A client may only quote their own receipts (SEC-03), a manager only
    // their warehouses' (AZ-04); the quote reveals the receipt's quantity
    // and deposit date.
    const receipt = await this.prisma.receipt.findFirst({
      where: {
        id: dto.receiptId,
        tenantId,
        ...ownRowScope(scope),
      },
      include: {
        commodity: true,
        warehouse: { select: { id: true, name: true, location: true } },
      },
    });
    if (!receipt) throw new NotFoundException('Receipt not found');
    if (dto.quantity > Number(receipt.quantity)) {
      throw new BadRequestException(
        'Requested quantity exceeds available quantity',
      );
    }

    const policy = await this.storageFees.resolvePolicy(
      tenantId,
      receipt.warehouseId,
      receipt.commodityId,
    );
    // Through the planned date when given: what the withdrawal will charge
    // (FEE-03). Otherwise storage to now.
    let throughDate = new Date();
    if (dto.plannedDate) {
      const planned = new Date(dto.plannedDate);
      assertPlannedDateAhead(planned);
      throughDate = endOfPlannedDay(planned);
    }
    const storageFee = this.storageFees.calculateFee(
      policy,
      dto.quantity,
      measureOf(receipt.commodity),
      receipt.dateOfDeposit,
      throughDate,
    );
    const handlingFee = await this.paymentSettings.handlingFee(tenantId);
    const totalFee = storageFee.add(handlingFee);

    return {
      totalFee: toNum(totalFee),
      breakdown: {
        quantity: dto.quantity,
        unit: receipt.commodity.unitOfMeasure,
        storageFee: toNum(storageFee),
        handlingFee: toNum(handlingFee),
        // Kept for FE backward compat — equals policy.rate. The actual fee
        // depends on policy.feeType (per-day / per-week / etc.) so always
        // render with the policy block below for accurate context.
        feePerUnit: policy.rate,
        policy: {
          id: policy.id,
          feeType: policy.feeType,
          rate: policy.rate,
          billingFrequency: policy.billingFrequency,
          gracePeriodDays: policy.gracePeriodDays,
          latePenaltyPct: policy.latePenaltyPct,
          currency: policy.currency,
          scope: policy.warehouseId
            ? policy.commodityId
              ? 'warehouse+commodity'
              : 'warehouse'
            : policy.commodityId
              ? 'commodity'
              : 'tenant-default',
        },
        period: {
          depositDate: receipt.dateOfDeposit,
          throughDate,
        },
      },
    };
  }

  /**
   * Request = HOLD on the selected receipt. The ledger atomically splits it
   * into a HELD_WITHDRAWAL node (this withdrawal's receipt) + an ACTIVE
   * remainder. The Withdrawal row is keyed to a pre-generated id so the hold
   * (idempotent) and the row creation are self-healing on retry.
   */
  async createWithdrawalRequest(
    tenantId: string,
    dto: CreateWithdrawalDto,
    clientId: string,
    actorUserId?: string,
    opts: { isOnBehalf?: boolean } = {},
  ) {
    if (dto.quantity <= 0) {
      throw new BadRequestException('Quantity must be greater than zero');
    }
    const plannedDate = new Date(dto.plannedDate);
    assertPlannedDateAhead(plannedDate);

    // The receipt must belong to the client the withdrawal is for: the
    // caller themselves, or the client a warehouse manager acts for
    // (SEC-03). Anything else is "not found".
    const sourceReceipt = await this.prisma.receipt.findFirst({
      where: { id: dto.receiptId, tenantId, clientId },
      include: { commodity: true },
    });
    if (!sourceReceipt) throw new NotFoundException('Receipt not found');

    // ── State checks (used to happen inside ledger.hold; now we pre-check
    // because the hold is deferred to confirm-payment). The receipt must
    // be a live, admin-approved leaf at creation time.
    if (sourceReceipt.status !== 'ACTIVE') {
      // Special-case HELD_LIEN — surface the financier awareness signal
      // per spec §6 (`withdrawal.blocked_by_lien`). The client wouldn't
      // normally reach here (the FE only offers ACTIVE leaves for
      // withdrawal), so this catches API misuse or a race with a
      // just-accepted pledge. Best-effort notification — a failure here
      // must not swallow the 409 to the client.
      if (sourceReceipt.status === 'HELD_LIEN') {
        void this.notifyLienHoldersOfBlockedWithdrawal(
          tenantId,
          sourceReceipt.id,
          clientId,
        ).catch(() => undefined);
      }
      throw new ReceiptNotTransactableException(
        sourceReceipt.id,
        sourceReceipt.status,
        sourceReceipt.approvalStatus,
      );
    }
    if (sourceReceipt.approvalStatus !== 'APPROVED' || sourceReceipt.isParent) {
      throw new ReceiptNotTransactableException(
        sourceReceipt.id,
        sourceReceipt.isParent ? 'SPLIT' : sourceReceipt.status,
        sourceReceipt.approvalStatus,
      );
    }
    assertQuantityForUnit(dto.quantity, sourceReceipt.commodity.unitOfMeasure);

    // Fail fast, before any code is checked: a refused request leaves the
    // client's code usable (AZ-09). The same checks run again under the
    // receipt's row lock below, which is what makes them hold (B-2).
    await this.assertReservable({
      tenantId,
      clientId,
      receiptId: sourceReceipt.id,
      receiptQuantity: sourceReceipt.quantity,
      quantity: dto.quantity,
      unit: sourceReceipt.commodity.unitOfMeasure,
    });

    // The fee covers storage through the planned day (FEE-03, decision
    // D-5), under the policy that applies now via the fallback chain
    // (warehouse+commodity → warehouse → commodity → tenant default). Its
    // terms are kept with the withdrawal for any late fee at dispatch.
    const policy = await this.storageFees.resolvePolicy(
      tenantId,
      sourceReceipt.warehouseId,
      sourceReceipt.commodityId,
    );
    const feeTerms = feeTermsOf(policy);
    const storageFee = this.storageFees.calculateFee(
      feeTerms,
      dto.quantity,
      measureOf(sourceReceipt.commodity),
      sourceReceipt.dateOfDeposit,
      endOfPlannedDay(plannedDate),
    );
    const handlingFee = await this.paymentSettings.handlingFee(tenantId);
    const totalFee = storageFee.add(handlingFee);

    // 2FA gate, on the receipt's owner, once the request itself checks out
    // (AZ-09): a refused request leaves the code usable.
    //  - client-initiated: nothing with 2FA off; else their PIN + an OTP
    //  - WM on-behalf: always an OTP sent to the client, who reads it to
    //    the WM, requested for this receipt (AZ-08)
    const otp = await this.security.verifyTransactionAuth({
      userId: clientId,
      purpose: 'WITHDRAWAL',
      pin: dto.pin,
      otp: dto.otp,
      isOnBehalf: opts.isOnBehalf,
      // On-behalf, the code approves this quantity too (AZ-08).
      resourceId: opts.isOnBehalf
        ? onBehalfBinding(sourceReceipt.id, { quantity: dto.quantity })
        : sourceReceipt.id,
    });

    const withdrawalId = randomUUID();
    const filedBy = actorUserId ?? clientId;
    // NOTE: the ledger.hold call deliberately does NOT happen here anymore.
    // We point the new Withdrawal row at the ORIGINAL receipt and let it
    // stay ACTIVE. The hold (and the receipt split into a HELD_WITHDRAWAL
    // child) is deferred to confirmPayment — so an abandoned create flow
    // never leaves the client's receipt tied up.
    const withdrawal = await this.prisma.$transaction(async (tx) => {
      // Two creates for one receipt (a double click, a retry, a second
      // tab) queue here; the second then sees the first's reservation and
      // is refused like any resubmit (B-2).
      await lockReceiptForUpdate(tx, sourceReceipt.id, tenantId);
      const current = await tx.receipt.findUniqueOrThrow({
        where: { id: sourceReceipt.id },
        select: {
          status: true,
          approvalStatus: true,
          isParent: true,
          quantity: true,
        },
      });
      if (
        current.status !== 'ACTIVE' ||
        current.approvalStatus !== 'APPROVED' ||
        current.isParent
      ) {
        throw new ReceiptNotTransactableException(
          sourceReceipt.id,
          current.isParent ? 'SPLIT' : current.status,
          current.approvalStatus,
        );
      }
      await this.assertReservable(
        {
          tenantId,
          clientId,
          receiptId: sourceReceipt.id,
          receiptQuantity: current.quantity,
          quantity: dto.quantity,
          unit: sourceReceipt.commodity.unitOfMeasure,
        },
        tx,
      );
      await this.security.spendOtp(otp, tx);
      const created = await tx.withdrawal.create({
        data: {
          id: withdrawalId,
          reference: `W-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
          receiptId: sourceReceipt.id,
          clientId,
          tenantId,
          quantity: dto.quantity,
          reason: dto.reason,
          plannedDate,
          status: WithdrawalStatus.PENDING_PAYMENT,
          storageFee,
          handlingFee,
          totalFee,
          feeTerms: feeTerms as unknown as Prisma.InputJsonValue,
          createdById: filedBy,
        },
      });
      // Written with the request (AUD-01): who filed it, and for whom.
      await tx.activityLog.create({
        data: {
          tenantId,
          userId: filedBy,
          action: 'withdrawal.requested',
          entityType: 'WITHDRAWAL',
          entityId: created.id,
          description: `${created.reference}: ${dto.quantity} ${sourceReceipt.commodity.unitOfMeasure} of ${sourceReceipt.commodity.name} from receipt ${sourceReceipt.receiptNumber}${opts.isOnBehalf ? ', filed by a warehouse manager for the client' : ''}`,
          metadata: {
            clientId,
            onBehalf: !!opts.isOnBehalf,
            totalFee: totalFee.toFixed(2),
          } as Prisma.InputJsonValue,
        },
      });
      return created;
    });

    // ── Notifications ──────────────────────────────────────────────────────
    // Tenant admins enter the payment-confirmation queue; the client gets
    // a "we received your request" trail with the amount due.
    const summary = `${withdrawal.reference}: ${dto.quantity} ${sourceReceipt.commodity.unitOfMeasure} of ${sourceReceipt.commodity.name} (fee ₦${totalFee.toNumber().toLocaleString()})`;
    void this.notifications.notifyTenantAdmins(tenantId, {
      type: 'WITHDRAWAL_REQUESTED',
      title: 'New withdrawal request',
      body: summary,
      relatedEntityType: 'withdrawal',
      relatedEntityId: withdrawal.id,
      data: {
        reference: withdrawal.reference,
        quantity: dto.quantity,
        totalFee: toNum(totalFee),
        warehouseId: sourceReceipt.warehouseId,
      },
    });
    void this.notifications.notifyUser(clientId, {
      tenantId,
      type: 'WITHDRAWAL_REQUESTED',
      title: 'Withdrawal requested — awaiting payment confirmation',
      body: summary,
      relatedEntityType: 'withdrawal',
      relatedEntityId: withdrawal.id,
    });

    return {
      id: withdrawal.id,
      reference: withdrawal.reference,
      status: withdrawal.status,
      quantity: toNum(withdrawal.quantity),
      fee: toNum(withdrawal.totalFee),
      storageFee: toNum(withdrawal.storageFee),
      handlingFee: toNum(withdrawal.handlingFee),
      currency: withdrawal.currency,
      reason: withdrawal.reason,
      plannedDate: withdrawal.plannedDate,
      // The fee covers storage up to here (FEE-03).
      feeThrough: endOfPlannedDay(plannedDate),
      // Where to pay (FEAT-02): the warehouse's account, else the
      // organisation's; null when neither is set.
      paymentDestination: await this.paymentSettings.destinationFor(
        tenantId,
        sourceReceipt.warehouseId,
      ),
      // No held child yet — the receipt isn't split until payment is
      // confirmed. We surface the source receipt instead so the FE can
      // still link the row back to its inventory record.
      sourceReceiptId: sourceReceipt.id,
      heldReceiptId: null,
    };
  }

  /**
   * How much of `receipt.quantity` is still available for a new withdrawal
   * request, after we subtract the quantity reserved by OTHER live
   * PENDING_PAYMENT withdrawals against the same receipt. "Live" means
   * within the PENDING_PAYMENT_TTL_MINUTES window — older rows are treated
   * as abandoned. This is a soft reservation, not a ledger hold; it only
   * affects what the create endpoint will accept.
   */
  /**
   * Fire the `WITHDRAWAL_BLOCKED_BY_LIEN` awareness notification to all
   * users of the financier org holding the lien on this receipt. Best-
   * effort — a notifications failure must not swallow the 409 the client
   * is already getting.
   */
  private async notifyLienHoldersOfBlockedWithdrawal(
    tenantId: string,
    receiptId: string,
    clientId: string,
  ) {
    const lien = await this.prisma.lien.findFirst({
      where: {
        receiptId,
        status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
      },
      include: {
        financierOrg: { select: { id: true, name: true } },
        receipt: { select: { receiptNumber: true } },
        client: { select: { firstName: true, lastName: true } },
      },
    });
    if (!lien) return; // No matching lien — nothing to notify about.

    // Once an hour per lien is enough: repeated attempts don't alert the
    // bank again (R-70).
    const recent = await this.prisma.notification.findFirst({
      where: {
        type: 'WITHDRAWAL_BLOCKED_BY_LIEN',
        relatedEntityId: lien.id,
        createdAt: { gt: new Date(Date.now() - 60 * 60 * 1000) },
      },
      select: { id: true },
    });
    if (recent) return;
    await this.notifications.notifyFinancierOrg(lien.financierOrgId, {
      tenantId,
      type: 'WITHDRAWAL_BLOCKED_BY_LIEN',
      title: 'Blocked withdrawal on liened stock',
      body: `${lien.client.firstName} ${lien.client.lastName} attempted to withdraw against receipt ${lien.receipt.receiptNumber} which is under lien to your organisation.`,
      relatedEntityType: 'lien',
      relatedEntityId: lien.id,
    });
  }

  /**
   * Refuses a withdrawal of `quantity` from a receipt when the client
   * already has one awaiting payment on it (`PENDING_WITHDRAWAL_EXISTS`,
   * which the FE resumes), or when other live reservations leave too little
   * (`INSUFFICIENT_AVAILABLE_QUANTITY`). Runs in `tx` when given: the
   * create transaction makes the check binding; without it, it's the early
   * check.
   */
  private async assertReservable(
    args: {
      tenantId: string;
      clientId: string;
      receiptId: string;
      receiptQuantity: Prisma.Decimal;
      quantity: number;
      unit: string;
    },
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const cutoff = new Date(
      Date.now() - PENDING_PAYMENT_TTL_MINUTES * 60 * 1000,
    );
    const live = {
      tenantId: args.tenantId,
      receiptId: args.receiptId,
      status: WithdrawalStatus.PENDING_PAYMENT,
      createdAt: { gt: cutoff },
    };
    // The most common conflict: the same client's own request, from the
    // back-then-forward wizard case. A distinct code lets the FE resume it.
    const own = {
      where: { ...live, clientId: args.clientId },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        reference: true,
        quantity: true,
        totalFee: true,
        plannedDate: true,
        createdAt: true,
      },
    } satisfies Prisma.WithdrawalFindFirstArgs;
    const existing = tx
      ? await tx.withdrawal.findFirst(own)
      : await this.prisma.withdrawal.findFirst(own);
    if (existing) {
      throw new ConflictException({
        code: 'PENDING_WITHDRAWAL_EXISTS',
        message:
          'A withdrawal is already in progress for this receipt and is awaiting payment confirmation. Resume that one or cancel it before starting a new request.',
        existing: {
          id: existing.id,
          reference: existing.reference,
          quantity: toNum(existing.quantity),
          fee: toNum(existing.totalFee),
          plannedDate: existing.plannedDate,
          createdAt: existing.createdAt,
        },
      });
    }
    // Anything else live is someone else's reservation (rare: shared
    // accounts, or a manager acting for the client at the same time).
    const sum = { where: live, _sum: { quantity: true } } as const;
    const reserved = tx
      ? await tx.withdrawal.aggregate(sum)
      : await this.prisma.withdrawal.aggregate(sum);
    const available = new Prisma.Decimal(args.receiptQuantity).sub(
      reserved._sum?.quantity ?? 0,
    );
    if (available.lessThan(args.quantity)) {
      throw new ConflictException({
        code: 'INSUFFICIENT_AVAILABLE_QUANTITY',
        message: `Only ${toNum(available)} ${args.unit} available on this receipt — other pending withdrawals are reserving the rest.`,
        available: toNum(available),
        unit: args.unit,
      });
    }
  }

  private async loadWithdrawal(tenantId: string, id: string) {
    const w = await this.prisma.withdrawal.findFirst({
      where: { id, tenantId },
    });
    if (!w) throw new NotFoundException('Withdrawal not found');
    return w;
  }

  /**
   * Who may act on a withdrawal before approval: its owning client, a
   * tenant admin, or a warehouse manager currently assigned to the
   * receipt's warehouse. Co-WMs at the same site can cover for each other —
   * we don't require it to be the WM who filed the original request.
   */
  private async assertMayHandle(
    tenantId: string,
    w: { clientId: string; receiptId: string },
    actorUserId: string,
    actorRoles: string[],
    action: string,
  ) {
    if (w.clientId === actorUserId) return;
    if (actorRoles.includes('TENANT_ADMIN')) return;
    if (actorRoles.includes('WAREHOUSE_MANAGER')) {
      const assignment = await this.prisma.warehouseManagerAssignment.findFirst(
        {
          where: {
            tenantId,
            managerId: actorUserId,
            unassignedAt: null,
            warehouse: { receipts: { some: { id: w.receiptId } } },
          },
          select: { id: true },
        },
      );
      if (assignment) return;
    }
    throw new ForbiddenException(
      `Only the withdrawal owner, a tenant admin, or a warehouse manager assigned to the holding warehouse can ${action}`,
    );
  }

  /**
   * The client, or a manager at the receipt's warehouse, calls off a
   * withdrawal before paying for it (FLOW-03). Nothing is held until payment
   * is confirmed, so this only closes the request, the same way the expiry
   * job does: REJECTED, with the reason. Conditional, so a payment
   * confirmation racing it wins or loses cleanly.
   */
  async cancelWithdrawal(
    tenantId: string,
    withdrawalId: string,
    actorUserId: string,
    actorRoles: string[],
    reason?: string,
  ) {
    const w = await this.loadWithdrawal(tenantId, withdrawalId);
    await this.assertMayHandle(
      tenantId,
      w,
      actorUserId,
      actorRoles,
      'cancel it',
    );
    const why = reason?.trim() || 'Cancelled before payment.';
    // Who cancelled is the record of the cancellation, so it's written with
    // it (AUD-01).
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.withdrawal.updateMany({
        where: {
          id: w.id,
          tenantId,
          status: WithdrawalStatus.PENDING_PAYMENT,
        },
        data: {
          status: WithdrawalStatus.REJECTED,
          rejectionReason: why,
          rejectedById: actorUserId,
        },
      });
      if (moved.count === 0) {
        throw new ConflictException({
          code: 'WITHDRAWAL_NOT_PENDING_PAYMENT',
          message:
            'Only a withdrawal still awaiting payment can be cancelled; ask a tenant admin to reject it.',
        });
      }
      await tx.activityLog.create({
        data: {
          tenantId,
          userId: actorUserId,
          action: 'withdrawal.cancelled',
          entityType: 'WITHDRAWAL',
          entityId: w.id,
          description: `${w.reference} was cancelled before payment: ${why}`,
        },
      });
    });
    return {
      id: w.id,
      reference: w.reference,
      status: WithdrawalStatus.REJECTED,
      rejectionReason: why,
    };
  }

  async confirmPayment(
    tenantId: string,
    withdrawalId: string,
    actorUserId: string,
    actorRoles: string[],
  ) {
    const w = await this.loadWithdrawal(tenantId, withdrawalId);
    // Allowed: the withdrawal's owning client (self-attesting that they made
    // the transfer), a tenant admin (e.g. confirming a cash payment at the
    // desk), or a warehouse manager currently assigned to the held receipt's
    // warehouse (the WM-on-behalf flow — they collected cash/transfer from
    // the depositor at the desk and are recording it for them). The admin's
    // `approve` step is still the actual money-arrived verification; this
    // call is only the "payment received" signal.
    await this.assertMayHandle(
      tenantId,
      w,
      actorUserId,
      actorRoles,
      'confirm payment',
    );
    if (w.status !== WithdrawalStatus.PENDING_PAYMENT) {
      throw new BadRequestException(
        `Withdrawal is not awaiting payment (status: ${w.status})`,
      );
    }

    // ── This is where the ledger.hold now lives. Previously the hold ran at
    // create time, leaving the receipt visibly "Held Withdrawal" even before
    // the client/WM ever confirmed payment. Doing it here means the receipt
    // stays ACTIVE through the abandonable PENDING_PAYMENT phase and only
    // splits the moment something has actually been committed.
    //
    // Concurrency: if someone else just confirmed payment against the same
    // receipt for an overlapping quantity, ledger.hold rejects with an
    // InsufficientQuantity / state error — the FE surfaces it and the user
    // can resubmit. The original receipt's row hasn't been corrupted.
    // The status move and the hold commit together: a reject or expiry
    // racing this call either wins first (and nothing is held) or finds
    // the withdrawal already PAID_PENDING_APPROVAL with its goods held.
    //
    // The payment is recorded with the move (FEE-03, decision D-5): the
    // amount due is what was paid, the fee is locked through the planned
    // day, and the confirmer is kept.
    const paidAt = new Date();
    const updated = await withTransition(
      this.prisma,
      (tx) =>
        tx.withdrawal.updateMany({
          where: {
            id: w.id,
            tenantId,
            status: WithdrawalStatus.PENDING_PAYMENT,
          },
          data: {
            status: WithdrawalStatus.PAID_PENDING_APPROVAL,
            paidAt,
            paymentConfirmedById: actorUserId,
          },
        }),
      () =>
        new ConflictException({
          code: 'WITHDRAWAL_NOT_PENDING_PAYMENT',
          message: 'This withdrawal is no longer awaiting payment.',
        }),
      async (tx) => {
        // Read inside the transaction: the quantity may have been edited
        // since the first read.
        const current = await tx.withdrawal.findUniqueOrThrow({
          where: { id: w.id },
        });
        const { held } = await this.ledger.hold(
          {
            tenantId,
            sourceReceiptId: current.receiptId,
            quantity: current.quantity,
            heldStatus: 'HELD_WITHDRAWAL',
            txnType: 'WITHDRAWAL',
            txnId: w.id,
            actorUserId,
            idempotencyKey: `WITHDRAWAL:${w.id}:hold`,
          },
          { tx },
        );
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actorUserId,
            action: 'withdrawal.payment_confirmed',
            entityType: 'WITHDRAWAL',
            entityId: w.id,
            description: `${current.reference}: payment of ₦${current.totalFee.toNumber().toLocaleString()} confirmed`,
            metadata: {
              paidAmount: current.totalFee.toFixed(2),
            } as Prisma.InputJsonValue,
          },
        });
        // Re-point at the freshly minted held child so all downstream
        // stages (approve, dispatch/consume) operate on the right node.
        return tx.withdrawal.update({
          where: { id: w.id },
          data: {
            receiptId: held.id,
            paidAmount: current.totalFee,
            feeLockedThrough: endOfPlannedDay(current.plannedDate),
          },
        });
      },
    );

    void this.notifications.notifyTenantAdmins(tenantId, {
      type: 'WITHDRAWAL_PAYMENT_CONFIRMED',
      title: 'Withdrawal payment confirmed — awaiting approval',
      body: `${updated.reference}: payment confirmed; ready for approval.`,
      relatedEntityType: 'withdrawal',
      relatedEntityId: updated.id,
    });
    void this.notifications.notifyUser(w.clientId, {
      tenantId,
      type: 'WITHDRAWAL_PAYMENT_CONFIRMED',
      title: 'Payment confirmed',
      body: `${updated.reference}: payment received. Awaiting admin approval.`,
      relatedEntityType: 'withdrawal',
      relatedEntityId: updated.id,
    });

    return {
      id: updated.id,
      reference: updated.reference,
      status: updated.status,
      quantity: toNum(updated.quantity),
      paidAmount: toNum(updated.paidAmount),
      paidAt: updated.paidAt,
      feeLockedThrough: updated.feeLockedThrough,
    };
  }

  async approveWithdrawal(
    tenantId: string,
    withdrawalId: string,
    actorUserId: string,
  ) {
    const w = await this.loadWithdrawal(tenantId, withdrawalId);
    if (w.status !== WithdrawalStatus.PAID_PENDING_APPROVAL) {
      throw new BadRequestException(
        `Withdrawal is not awaiting approval (status: ${w.status})`,
      );
    }
    // Maker-checker (SEC-05): whoever confirmed the payment can't approve
    // the withdrawal. The confirmation placed the hold, so its event names
    // the confirmer.
    const confirmation = await this.prisma.inventoryEvent.findFirst({
      where: {
        tenantId,
        txnType: 'WITHDRAWAL',
        txnId: w.id,
        eventType: 'HOLD_PLACED',
      },
      select: { actorUserId: true },
    });
    if (
      w.paymentConfirmedById === actorUserId ||
      confirmation?.actorUserId === actorUserId
    ) {
      throw new ForbiddenException({
        code: 'SELF_APPROVAL_NOT_ALLOWED',
        message:
          'You confirmed the payment for this withdrawal, so another administrator must approve it.',
      });
    }
    const updated = await withTransition(
      this.prisma,
      (tx) =>
        tx.withdrawal.updateMany({
          where: {
            id: w.id,
            tenantId,
            status: WithdrawalStatus.PAID_PENDING_APPROVAL,
          },
          data: {
            status: WithdrawalStatus.APPROVED,
            approvedById: actorUserId,
            approvedAt: new Date(),
          },
        }),
      () =>
        new ConflictException({
          code: 'WITHDRAWAL_NOT_AWAITING_APPROVAL',
          message:
            'This withdrawal was rejected or changed while your request was in flight.',
        }),
      async (tx) => {
        const current = await tx.withdrawal.findUniqueOrThrow({
          where: { id: w.id },
        });
        await this.ledger.approveHold(
          {
            tenantId,
            heldReceiptId: current.receiptId,
            expectedStatus: 'HELD_WITHDRAWAL',
            expectedTxnId: w.id,
            actorUserId,
            idempotencyKey: `WITHDRAWAL:${w.id}:approveHold`,
          },
          { tx },
        );
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actorUserId,
            action: 'withdrawal.approved',
            entityType: 'WITHDRAWAL',
            entityId: w.id,
            description: `${current.reference} was approved`,
          },
        });
        return current;
      },
    );

    // Notify the client + the warehouse managers for this receipt's warehouse
    // (WM dispatch queue lights up).
    const heldReceipt = await this.prisma.receipt.findUnique({
      where: { id: w.receiptId },
      select: { warehouseId: true },
    });
    void this.notifications.notifyUser(w.clientId, {
      tenantId,
      type: 'WITHDRAWAL_APPROVED',
      title: 'Withdrawal approved — awaiting dispatch',
      body: `${updated.reference}: approved by admin. The warehouse manager will dispatch shortly.`,
      relatedEntityType: 'withdrawal',
      relatedEntityId: updated.id,
    });
    if (heldReceipt?.warehouseId) {
      void this.notifications.notifyWarehouseManagersOf(
        tenantId,
        heldReceipt.warehouseId,
        {
          type: 'WITHDRAWAL_APPROVED',
          title: 'Withdrawal ready to dispatch',
          body: `${updated.reference}: approved; please dispatch.`,
          relatedEntityType: 'withdrawal',
          relatedEntityId: updated.id,
        },
      );
    }

    return { id: updated.id, status: updated.status };
  }

  async rejectWithdrawal(
    tenantId: string,
    withdrawalId: string,
    actorUserId?: string,
    reason?: string,
  ) {
    const w = await this.loadWithdrawal(tenantId, withdrawalId);

    // COMPLETED is terminal — the goods are gone, nothing to undo. Anything
    // else is rejectable, including an already-REJECTED row whose linked
    // receipt was left in a HELD state by a prior code path (the legacy
    // create-time hold pattern, before the hold was deferred to
    // confirmPayment). Treating reject as idempotent lets you click it
    // again to clean up such orphans without us having to ship a one-off
    // data migration.
    if (w.status === WithdrawalStatus.COMPLETED) {
      throw new BadRequestException('Withdrawal is already completed');
    }

    // One transaction: move a live withdrawal to REJECTED, then release
    // the goods if (and only if) this withdrawal still holds them. Whether
    // to release is decided from the receipt inside the transaction, so a
    // confirm or approve racing this call can't leave goods held under a
    // REJECTED withdrawal.
    const { updated, wasAlreadyRejected, needsRelease } =
      await withSerializableTx(this.prisma, async (tx) => {
        const moved = await tx.withdrawal.updateMany({
          where: {
            id: w.id,
            tenantId,
            status: {
              in: [
                WithdrawalStatus.PENDING_PAYMENT,
                WithdrawalStatus.PAID_PENDING_APPROVAL,
                WithdrawalStatus.APPROVED,
              ],
            },
          },
          data: {
            status: WithdrawalStatus.REJECTED,
            rejectionReason: reason,
            rejectedById: actorUserId ?? null,
          },
        });
        const current = await tx.withdrawal.findUniqueOrThrow({
          where: { id: w.id },
        });
        if (moved.count === 0 && current.status !== WithdrawalStatus.REJECTED) {
          throw new ConflictException({
            code: 'WITHDRAWAL_NOT_REJECTABLE',
            message: `This withdrawal can no longer be rejected (status: ${current.status}).`,
          });
        }
        if (moved.count > 0) {
          await tx.activityLog.create({
            data: {
              tenantId,
              userId: actorUserId ?? null,
              action: 'withdrawal.rejected',
              entityType: 'WITHDRAWAL',
              entityId: w.id,
              description: reason
                ? `${current.reference} was rejected: ${reason}`
                : `${current.reference} was rejected`,
            },
          });
        }
        // An already-REJECTED row may still hold goods from an older code
        // path; re-rejecting releases them.
        const leaf = await tx.receipt.findFirst({
          where: { id: current.receiptId, tenantId },
          select: { status: true, sourceTxnId: true },
        });
        const holdsGoods =
          leaf?.status === 'HELD_WITHDRAWAL' &&
          (!leaf.sourceTxnId || leaf.sourceTxnId === w.id);
        if (holdsGoods) {
          await this.ledger.release(
            {
              tenantId,
              heldReceiptId: current.receiptId,
              expectedStatus: 'HELD_WITHDRAWAL',
              expectedTxnId: w.id,
              actorUserId,
              reason,
              idempotencyKey: `WITHDRAWAL:${w.id}:release`,
            },
            { tx },
          );
        }
        return {
          updated: current,
          wasAlreadyRejected: moved.count === 0,
          needsRelease: holdsGoods,
        };
      });

    if (!wasAlreadyRejected) {
      void this.notifications.notifyUser(w.clientId, {
        tenantId,
        type: 'WITHDRAWAL_REJECTED',
        title: 'Withdrawal rejected',
        body: reason
          ? `${updated.reference} was rejected. Reason: ${reason}`
          : `${updated.reference} was rejected.`,
        relatedEntityType: 'withdrawal',
        relatedEntityId: updated.id,
        data: reason ? { reason } : undefined,
      });
    }

    return {
      id: updated.id,
      status: updated.status,
      // Useful signal for the FE on the orphan-cleanup path — tells the UI
      // whether something was actually released so it can refresh the
      // receipt list immediately.
      releasedHold: needsRelease,
    };
  }

  /**
   * Completion = CONSUME the held node (all-or-nothing). The fee paid
   * stands (FEE-03, decision D-5); collecting after the paid-for period
   * adds a late fee, worked out from the terms the client was quoted
   * (decision D-6), recorded on the withdrawal and told to the client. It
   * doesn't hold up the dispatch.
   */
  async completeWithdrawal(
    tenantId: string,
    withdrawalId: string,
    actorUserId?: string,
  ) {
    const w = await this.loadWithdrawal(tenantId, withdrawalId);
    if (w.status !== WithdrawalStatus.APPROVED) {
      throw new BadRequestException(
        `Withdrawal must be APPROVED before completion (status: ${w.status})`,
      );
    }
    const heldReceipt = await this.prisma.receipt.findFirstOrThrow({
      where: { id: w.receiptId, tenantId },
      include: { commodity: true },
    });
    const dispatchedAt = new Date();
    const { terms, lockedThrough, lateFee } = await this.lateFeeAt(
      tenantId,
      w,
      heldReceipt,
      dispatchedAt,
    );

    // The goods leave and the withdrawal completes in one transaction.
    const { updated, consumed } = await withTransition(
      this.prisma,
      (tx) =>
        tx.withdrawal.updateMany({
          where: {
            id: w.id,
            tenantId,
            status: WithdrawalStatus.APPROVED,
            receiptId: heldReceipt.id,
          },
          data: {
            status: WithdrawalStatus.COMPLETED,
            lateFee,
            feeLockedThrough: lockedThrough,
            feesBilledAt: dispatchedAt,
            dispatchedAt,
            dispatchedById: actorUserId ?? null,
          },
        }),
      () =>
        new ConflictException({
          code: 'WITHDRAWAL_NOT_APPROVED',
          message:
            'This withdrawal was rejected or already dispatched while your request was in flight.',
        }),
      async (tx) => {
        const consumed = await this.ledger.consume(
          {
            tenantId,
            heldReceiptId: heldReceipt.id,
            expectedStatus: 'HELD_WITHDRAWAL',
            expectedTxnId: w.id,
            actorUserId,
            idempotencyKey: `WITHDRAWAL:${w.id}:consume`,
          },
          { tx },
        );
        const updated = await tx.withdrawal.findUniqueOrThrow({
          where: { id: w.id },
        });
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actorUserId ?? null,
            action: 'withdrawal.dispatched',
            entityType: 'WITHDRAWAL',
            entityId: w.id,
            description: lateFee.gt(0)
              ? `${updated.reference} was dispatched, with a late fee of ₦${lateFee.toNumber().toLocaleString()}`
              : `${updated.reference} was dispatched`,
            metadata: { lateFee: lateFee.toFixed(2) } as Prisma.InputJsonValue,
          },
        });
        return { updated, consumed };
      },
    );

    void this.notifications.notifyUser(w.clientId, {
      tenantId,
      type: 'WITHDRAWAL_DISPATCHED',
      title: 'Withdrawal dispatched',
      body: lateFee.gt(0)
        ? `${updated.reference} has been dispatched. It was collected after the planned date, so a late fee of ₦${lateFee.toNumber().toLocaleString()} applies.`
        : `${updated.reference} has been dispatched.`,
      relatedEntityType: 'withdrawal',
      relatedEntityId: updated.id,
      data: { totalFee: toNum(updated.totalFee), lateFee: toNum(lateFee) },
    });
    void this.notifications.notifyTenantAdmins(tenantId, {
      type: 'WITHDRAWAL_DISPATCHED',
      title: 'Withdrawal dispatched',
      body: `${updated.reference}: dispatched by WM.`,
      relatedEntityType: 'withdrawal',
      relatedEntityId: updated.id,
    });

    return {
      withdrawal: {
        id: updated.id,
        reference: updated.reference,
        status: updated.status,
        quantity: toNum(updated.quantity),
      },
      finalFees: {
        storageFee: toNum(updated.storageFee),
        handlingFee: toNum(updated.handlingFee),
        totalFee: toNum(updated.totalFee),
        paidAmount: toNum(updated.paidAmount),
        // Owed on top of what was paid, for collecting late (FEE-02).
        lateFee: toNum(lateFee),
        feeLockedThrough: lockedThrough,
        billedAt: updated.feesBilledAt,
        policy: terms
          ? {
              id: terms.policyId,
              feeType: terms.feeType,
              rate: terms.rate,
              billingFrequency: terms.billingFrequency,
              gracePeriodDays: terms.gracePeriodDays,
              latePenaltyPct: terms.latePenaltyPct,
              currency: terms.currency,
            }
          : null,
      },
      consumedReceipt: consumed.receiptNumber,
    };
  }

  /**
   * The late fee if the goods leave at `collectedAt` (FEE-02/03). Uses the
   * terms kept with the withdrawal; one filed before they were kept uses
   * the policy that applies now. Failing to price it (no policy any more,
   * or the commodity lost the weight a per-bag fee needs) doesn't block
   * dispatch: the late fee is then nothing.
   */
  private async lateFeeAt(
    tenantId: string,
    w: {
      id: string;
      quantity: Prisma.Decimal;
      plannedDate: Date;
      feeTerms: Prisma.JsonValue;
      feeLockedThrough: Date | null;
    },
    receipt: {
      warehouseId: string;
      commodityId: string;
      dateOfDeposit: Date;
      commodity: Parameters<typeof measureOf>[0];
    },
    collectedAt: Date,
  ): Promise<{
    terms: FeeTerms | null;
    lockedThrough: Date;
    lateFee: Prisma.Decimal;
  }> {
    const lockedThrough = w.feeLockedThrough ?? endOfPlannedDay(w.plannedDate);
    let terms = w.feeTerms as unknown as FeeTerms | null;
    try {
      terms ??= feeTermsOf(
        await this.storageFees.resolvePolicy(
          tenantId,
          receipt.warehouseId,
          receipt.commodityId,
        ),
      );
      const lateFee = this.storageFees.lateFee(
        terms,
        w.quantity,
        measureOf(receipt.commodity),
        receipt.dateOfDeposit,
        lockedThrough,
        collectedAt,
      );
      return { terms, lockedThrough, lateFee };
    } catch {
      return { terms, lockedThrough, lateFee: new Prisma.Decimal(0) };
    }
  }

  /**
   * What dispatching RIGHT NOW would charge. The fee on the withdrawal
   * stands (FEE-03); dispatching after the paid-for period adds the late
   * fee (FEE-02), which `delta` shows. Lets the WM (and the client) see it
   * before clicking dispatch.
   */
  async getFeeQuote(
    tenantId: string,
    withdrawalId: string,
    scope: AccessScope,
  ) {
    const w = await this.prisma.withdrawal.findFirst({
      where: {
        id: withdrawalId,
        tenantId,
        ...heldRowScope(scope),
      },
      include: { receipt: { include: { commodity: true } } },
    });
    if (!w) throw new NotFoundException('Withdrawal not found');

    const now = new Date();
    const { terms, lockedThrough, lateFee } = await this.lateFeeAt(
      tenantId,
      w,
      w.receipt,
      now,
    );

    return {
      currentlyOnRow: {
        storageFee: toNum(w.storageFee),
        handlingFee: toNum(w.handlingFee),
        totalFee: toNum(w.totalFee),
        paidAmount: toNum(w.paidAmount),
        billedAt: w.feesBilledAt,
      },
      projectedAtNow: {
        storageFee: toNum(w.storageFee),
        handlingFee: toNum(w.handlingFee),
        totalFee: toNum(w.totalFee.add(lateFee)),
        lateFee: toNum(lateFee),
        computedAt: now,
      },
      // The late fee dispatching now would add.
      delta: toNum(lateFee),
      feeLockedThrough: lockedThrough,
      policy: terms
        ? {
            id: terms.policyId,
            feeType: terms.feeType,
            rate: terms.rate,
            billingFrequency: terms.billingFrequency,
            gracePeriodDays: terms.gracePeriodDays,
            latePenaltyPct: terms.latePenaltyPct,
            currency: terms.currency,
          }
        : null,
    };
  }

  /**
   * Edit a previously-filed withdrawal. Permission + state model:
   *
   *   Caller is the OWNING client OR a TENANT_ADMIN OR a WM
   *   assigned to the held receipt's warehouse → permission OK.
   *
   *   PENDING_PAYMENT          → anyone above can edit (reason + plannedDate).
   *   PAID_PENDING_APPROVAL    → admin only.
   *   APPROVED                 → admin only (plannedDate still useful;
   *                              reason kept for record).
   *   COMPLETED / REJECTED     → 409. Terminal, no edits.
   *
   * The held inventory is NOT touched — those fields (quantity, receiptId)
   * are immutable here. If the quantity itself is wrong, reject the
   * withdrawal and refile.
   *
   * Audit: every change writes an ActivityLog row with before/after of the
   * touched fields, the actor's kind, the state at the time of edit, and the
   * (optional) editReason from the DTO.
   */
  async editWithdrawal(args: {
    tenantId: string;
    withdrawalId: string;
    actorUserId: string;
    actorRoles: string[];
    dto: EditWithdrawalDto;
  }) {
    const w = await this.prisma.withdrawal.findFirst({
      where: { id: args.withdrawalId, tenantId: args.tenantId },
    });
    if (!w) throw new NotFoundException('Withdrawal not found');

    if (
      w.status === WithdrawalStatus.COMPLETED ||
      w.status === WithdrawalStatus.REJECTED
    ) {
      throw new ConflictException(
        `This withdrawal is ${w.status.toLowerCase()} and cannot be edited.`,
      );
    }

    const isAdmin = args.actorRoles.includes('TENANT_ADMIN');
    const isOwner = w.clientId === args.actorUserId;
    let isAuthorizedWm = false;
    if (
      !isAdmin &&
      !isOwner &&
      args.actorRoles.includes('WAREHOUSE_MANAGER')
    ) {
      const heldReceipt = await this.prisma.receipt.findUnique({
        where: { id: w.receiptId },
        select: { warehouseId: true },
      });
      if (heldReceipt) {
        const assignment =
          await this.prisma.warehouseManagerAssignment.findFirst({
            where: {
              tenantId: args.tenantId,
              warehouseId: heldReceipt.warehouseId,
              managerId: args.actorUserId,
              unassignedAt: null,
            },
          });
        isAuthorizedWm = !!assignment;
      }
    }
    if (!isAdmin && !isOwner && !isAuthorizedWm) {
      throw new ForbiddenException(
        'Only the withdrawal owner, an admin, or an assigned WM can edit this withdrawal.',
      );
    }

    // State gate: non-admins can only edit while it's still PENDING_PAYMENT.
    // The spec says "WMs can only modify if the request is pending; else
    // it's the TA's duty." Same rule applies to the client editing their
    // own withdrawal — after they confirm payment, only the admin should
    // be touching the record.
    if (!isAdmin && w.status !== WithdrawalStatus.PENDING_PAYMENT) {
      throw new ConflictException(
        `This withdrawal is already ${w.status} — only a tenant admin can edit it now.`,
      );
    }

    const beforeAfter: Record<string, { from: unknown; to: unknown }> = {};
    const updateData: any = {};

    if (
      args.dto.reason !== undefined &&
      args.dto.reason !== (w.reason ?? null)
    ) {
      beforeAfter['reason'] = { from: w.reason, to: args.dto.reason };
      updateData.reason = args.dto.reason;
    }
    if (args.dto.plannedDate !== undefined) {
      const next = new Date(args.dto.plannedDate);
      if (next.toISOString() !== w.plannedDate.toISOString()) {
        assertPlannedDateAhead(next);
        beforeAfter['plannedDate'] = { from: w.plannedDate, to: next };
        updateData.plannedDate = next;
        // Before payment the fee follows the planned date (FEE-03). Once
        // paid, it's locked through the date it was paid for, and a later
        // collection is a late fee at dispatch.
        if (w.status === WithdrawalStatus.PENDING_PAYMENT) {
          const receipt = await this.prisma.receipt.findFirstOrThrow({
            where: { id: w.receiptId, tenantId: args.tenantId },
            include: { commodity: true },
          });
          const terms =
            (w.feeTerms as unknown as FeeTerms | null) ??
            feeTermsOf(
              await this.storageFees.resolvePolicy(
                args.tenantId,
                receipt.warehouseId,
                receipt.commodityId,
              ),
            );
          const storageFee = this.storageFees.calculateFee(
            terms,
            w.quantity,
            measureOf(receipt.commodity),
            receipt.dateOfDeposit,
            endOfPlannedDay(next),
          );
          const totalFee = storageFee.add(w.handlingFee);
          if (!totalFee.eq(w.totalFee)) {
            beforeAfter['totalFee'] = {
              from: w.totalFee.toFixed(2),
              to: totalFee.toFixed(2),
            };
            updateData.storageFee = storageFee;
            updateData.totalFee = totalFee;
          }
        }
      }
    }

    if (!Object.keys(updateData).length) {
      return {
        id: w.id,
        reference: w.reference,
        status: w.status,
        message: 'No changes to apply.',
      };
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.withdrawal.update({
        where: { id: w.id },
        data: updateData,
      });
      await tx.activityLog.create({
        data: {
          tenantId: args.tenantId,
          userId: args.actorUserId,
          action: 'WITHDRAWAL_EDITED',
          entityType: 'Withdrawal',
          entityId: w.id,
          metadata: {
            actorKind: isAdmin ? 'TA' : isOwner ? 'CLIENT' : 'WM',
            stateAtEdit: w.status,
            changes: beforeAfter,
            editReason: args.dto.editReason ?? null,
          } as any,
        },
      });
      return u;
    });

    // Best-effort notifications.
    if (!isOwner) {
      void this.notifications.notifyUser(w.clientId, {
        tenantId: args.tenantId,
        type: 'WITHDRAWAL_REQUESTED',
        title: 'Your withdrawal was updated',
        body: `${updated.reference}: details were edited by ${isAdmin ? 'a tenant admin' : 'a warehouse manager'}.`,
        relatedEntityType: 'withdrawal',
        relatedEntityId: w.id,
        data: { changedFields: Object.keys(beforeAfter) },
      });
    }
    if (!isAdmin) {
      void this.notifications.notifyTenantAdmins(args.tenantId, {
        type: 'WITHDRAWAL_REQUESTED',
        title: 'Withdrawal updated',
        body: `${updated.reference}: details were edited prior to admin action.`,
        relatedEntityType: 'withdrawal',
        relatedEntityId: w.id,
        data: { changedFields: Object.keys(beforeAfter) },
      });
    }

    return {
      id: updated.id,
      reference: updated.reference,
      status: updated.status,
      fee: toNum(updated.totalFee),
      changedFields: Object.keys(beforeAfter),
      message: 'Withdrawal updated.',
    };
  }

  async getWithdrawalDetail(tenantId: string, id: string, scope: AccessScope) {
    const w = await this.prisma.withdrawal.findFirst({
      where: {
        id,
        tenantId,
        ...heldRowScope(scope),
      },
      include: {
        receipt: {
          include: {
            commodity: true,
            warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
          },
        },
        client: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        createdBy: actorSelect,
        paymentConfirmedBy: actorSelect,
        approvedBy: actorSelect,
        rejectedBy: actorSelect,
        dispatchedBy: actorSelect,
      },
    });
    if (!w) throw new NotFoundException('Withdrawal not found');

    return {
      id: w.id,
      reference: w.reference,
      status: w.status,
      quantity: toNum(w.quantity),
      reason: w.reason,
      plannedDate: w.plannedDate,
      storageFee: toNum(w.storageFee),
      handlingFee: toNum(w.handlingFee),
      totalFee: toNum(w.totalFee),
      currency: w.currency,
      // The payment record (FEE-03) and any late fee at dispatch (FEE-02).
      paidAmount: toNum(w.paidAmount),
      paidAt: w.paidAt,
      feeLockedThrough: w.feeLockedThrough,
      lateFee: toNum(w.lateFee),
      rejectionReason: w.rejectionReason,
      approvedAt: w.approvedAt,
      dispatchedAt: w.dispatchedAt,
      // Who did what (AUD-01); null where no one did, or before this was kept.
      actors: {
        createdBy: actor(w.createdBy),
        paymentConfirmedBy: actor(w.paymentConfirmedBy),
        approvedBy: actor(w.approvedBy),
        rejectedBy: actor(w.rejectedBy),
        dispatchedBy: actor(w.dispatchedBy),
      },
      // Where to pay (FEAT-02).
      paymentDestination: await this.paymentSettings.destinationFor(
        tenantId,
        w.receipt.warehouseId,
      ),
      receipt: {
        id: w.receipt.id,
        receiptNumber: w.receipt.receiptNumber,
        commodity: w.receipt.commodity.name,
        warehouse: w.receipt.warehouse.name,
      },
      client: w.client,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    };
  }
}
