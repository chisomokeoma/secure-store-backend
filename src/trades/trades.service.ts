import {
  Injectable,
  BadRequestException,
  ConflictException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Prisma, TradeStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { WAREHOUSE_PUBLIC_SELECT } from '../common/projections';
import { toNum } from '../common/decimal';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import { withSerializableTx, withTransition } from '../inventory/inventory.tx';
import { NotificationsService } from '../notifications/notifications.service';
import { SecurityService } from '../security/security.service';
import { onBehalfBinding } from '../security/otp-binding';
import { AccessScope, tradeScope } from '../common/access-scope';
import { pageParams } from '../common/pagination';

/** How long a marketplace listing stays open (FLOW-06, decision D-9). */
export function listingTtlDays(): number {
  const n = Number(process.env.TRADE_LISTING_TTL_DAYS);
  return Number.isInteger(n) && n > 0 ? n : 14;
}

/** A trade that is no longer listed: sold, cancelled or lapsed. */
function tradeNotListed(status: TradeStatus) {
  return new ConflictException({
    code: 'TRADE_NOT_LISTED',
    message: `This trade is no longer listed (status: ${status}).`,
  });
}

/** A listing still open for sale: LISTED and not lapsed. */
const OPEN_LISTING = (now: Date) => ({
  status: TradeStatus.LISTED,
  OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
});

@Injectable()
export class TradesService {
  private readonly log = new Logger(TradesService.name);

  constructor(
    private prisma: PrismaService,
    private ledger: InventoryLedgerService,
    private notifications: NotificationsService,
    private security: SecurityService,
  ) {}

  async getTrades(
    tenantId: string,
    filters: { status?: string; page?: string; limit?: string; search?: string },
    scope: AccessScope,
  ) {
    // Bounded: at most 100 a page, and no NaN or negative values (R-09).
    const { page, limit, skip } = pageParams(filters.page, filters.limit, 10);

    const where: any = { tenantId };
    if (filters.status) where.status = filters.status as TradeStatus;

    // Clients see trades they are seller or buyer of, managers their
    // warehouses' trades; combined with the search OR via AND.
    const ands: any[] = [tradeScope(scope)];
    if (filters.search) {
      ands.push({
        OR: [
          { reference: { contains: filters.search, mode: 'insensitive' } },
          {
            receipt: {
              receiptNumber: {
                contains: filters.search,
                mode: 'insensitive',
              },
            },
          },
          {
            receipt: {
              commodity: {
                name: { contains: filters.search, mode: 'insensitive' },
              },
            },
          },
          {
            seller: {
              firstName: { contains: filters.search, mode: 'insensitive' },
            },
          },
          {
            seller: {
              lastName: { contains: filters.search, mode: 'insensitive' },
            },
          },
        ],
      });
    }
    if (ands.length === 1) Object.assign(where, ands[0]);
    else if (ands.length > 1) where.AND = ands;

    const [trades, total] = await Promise.all([
      this.prisma.trade.findMany({
        where,
        include: {
          receipt: { include: { commodity: true } },
          seller: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.trade.count({ where }),
    ]);

    return {
      data: trades.map((t) => ({
        id: t.id,
        reference: t.reference,
        receiptNumber: t.receipt.receiptNumber,
        commodityName: t.receipt.commodity.name,
        quantity: toNum(t.quantity),
        pricePerUnit: toNum(t.pricePerUnit),
        totalPrice: toNum(t.totalPrice),
        seller: `${t.seller.firstName} ${t.seller.lastName}`,
        status: t.status,
        createdAt: t.createdAt,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Reworked flow: select an ACTIVE receipt and push the whole thing to the
   * exchange. The ledger HOLDs it as HELD_TRADE. No client-entered quantity;
   * price is an optional ask (final price is exchange/settlement-driven).
   */
  async createTrade(
    tenantId: string,
    dto: {
      receiptId: string;
      pin?: string;
      otp?: string;
      pricePerUnit: number;
    },
    sellerId: string,
    actorUserId?: string,
    opts: { isOnBehalf?: boolean } = {},
  ) {
    // Only the seller's own receipt (SEC-03): the caller themselves, or the
    // client a warehouse manager acts for. Anything else is "not found".
    const receipt = await this.prisma.receipt.findFirst({
      where: { id: dto.receiptId, tenantId, clientId: sellerId },
      include: { commodity: { select: { unitOfMeasure: true } } },
    });
    if (!receipt) throw new NotFoundException('Receipt not found');

    // 2FA gate on the receipt's owner — see
    // WithdrawalsService.createWithdrawalRequest for semantics. The code is
    // spent with the listing, so a refused listing leaves it usable.
    const otp = await this.security.verifyTransactionAuth({
      userId: sellerId,
      purpose: 'TRADE',
      pin: dto.pin,
      otp: dto.otp,
      isOnBehalf: opts.isOnBehalf,
      // On-behalf, the code approves this price too (AZ-08).
      resourceId: opts.isOnBehalf
        ? onBehalfBinding(receipt.id, { pricePerUnit: dto.pricePerUnit })
        : receipt.id,
    });

    const tradeId = randomUUID();
    // Hold and listing commit together, so goods are never held without a
    // trade that can release them.
    const { held, trade } = await withSerializableTx(
      this.prisma,
      async (tx) => {
        await this.security.spendOtp(otp, tx);
        const { held } = await this.ledger.hold(
          {
            tenantId,
            sourceReceiptId: receipt.id,
            quantity: receipt.quantity,
            heldStatus: 'HELD_TRADE',
            txnType: 'TRADE',
            txnId: tradeId,
            actorUserId: actorUserId ?? sellerId,
            idempotencyKey: `TRADE:${tradeId}:hold`,
          },
          { tx },
        );
        // The seller sets the price, and the listing lapses after a while
        // (FLOW-06, decision D-9). The total is exact (DATA-01).
        const trade = await tx.trade.create({
          data: {
            id: tradeId,
            reference: `T-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
            receiptId: held.id,
            sellerId,
            tenantId,
            quantity: held.quantity,
            pricePerUnit: dto.pricePerUnit,
            totalPrice: held.quantity
              .mul(dto.pricePerUnit)
              .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
            status: TradeStatus.LISTED,
            expiresAt: new Date(Date.now() + listingTtlDays() * 86_400_000),
            createdById: actorUserId ?? sellerId,
          },
        });
        // Who listed it, and for whom (AUD-01).
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actorUserId ?? sellerId,
            action: 'trade.listed',
            entityType: 'TRADE',
            entityId: trade.id,
            description: `${trade.reference}: receipt ${held.receiptNumber} listed at ₦${dto.pricePerUnit.toLocaleString()} per unit${opts.isOnBehalf ? ', by a warehouse manager for the client' : ''}`,
            metadata: { sellerId, onBehalf: !!opts.isOnBehalf },
          },
        });
        return { held, trade };
      },
    );
    const qty = trade.quantity;

    void this.notifications.notifyUser(sellerId, {
      tenantId,
      type: 'TRADE_LISTED',
      title: 'Trade listed on the exchange',
      body: `${trade.reference}: ${qty} units of ${held.receiptNumber} are now listed.`,
      relatedEntityType: 'trade',
      relatedEntityId: trade.id,
    });
    void this.notifications.notifyTenantAdmins(tenantId, {
      type: 'TRADE_LISTED',
      title: 'New trade listing',
      body: `${trade.reference}: receipt ${held.receiptNumber} (${qty} units) listed.`,
      relatedEntityType: 'trade',
      relatedEntityId: trade.id,
    });

    return {
      id: trade.id,
      reference: trade.reference,
      status: trade.status,
      quantity: toNum(trade.quantity),
      pricePerUnit: toNum(trade.pricePerUnit),
      totalPrice: toNum(trade.totalPrice),
      unit: receipt.commodity.unitOfMeasure,
      expiresAt: trade.expiresAt,
      listedReceipt: held.receiptNumber,
    };
  }

  private async loadTrade(tenantId: string, id: string) {
    const t = await this.prisma.trade.findFirst({ where: { id, tenantId } });
    if (!t) throw new NotFoundException('Trade not found');
    return t;
  }

  /**
   * Interim settlement (the webhook + storage-fee flow is deferred). Kept as a
   * clean composition of ledger primitives — no new primitive: transfer
   * ownership to the buyer, then release so the buyer holds an ACTIVE receipt
   * with the full lineage preserved.
   */
  async settleTrade(
    tenantId: string,
    tradeId: string,
    buyerId: string,
    actorUserId?: string,
  ) {
    const trade = await this.loadTrade(tenantId, tradeId);
    if (trade.sellerId === buyerId) {
      throw new BadRequestException('Buyer and seller cannot be the same');
    }
    if (
      trade.status === TradeStatus.SETTLED &&
      trade.buyerId === buyerId
    ) {
      const buyer = await this.prisma.user.findFirst({
        where: { id: buyerId, tenantId },
      });
      return {
        id: trade.id,
        reference: trade.reference,
        status: trade.status,
        newOwner: buyer ? `${buyer.firstName} ${buyer.lastName}` : '',
      };
    }
    if (trade.status !== TradeStatus.LISTED) throw tradeNotListed(trade.status);
    const buyer = await this.prisma.user.findFirst({
      where: { id: buyerId, tenantId },
    });
    if (!buyer) throw new NotFoundException('Buyer not found');

    // Claim the listing, then move the goods, in one transaction.
    await withTransition(
      this.prisma,
      (tx) =>
        tx.trade.updateMany({
          // A lapsed listing can't be bought, even before the expiry job
          // has closed it.
          where: { id: tradeId, tenantId, ...OPEN_LISTING(new Date()) },
          data: {
            status: TradeStatus.SETTLED,
            buyerId,
            settledAt: new Date(),
          },
        }),
      () =>
        new ConflictException({
          code: 'TRADE_NOT_LISTED',
          message:
            'This trade was settled or cancelled while your request was in flight.',
        }),
      // The sold lot closes as TRADED_OUT; the buyer gets a new receipt of
      // their own (EXP-06, decision D-9). Who settled it is written with it
      // (AUD-01).
      async (tx) => {
        await this.ledger.transferToNewOwner(
          {
            tenantId,
            heldReceiptId: trade.receiptId,
            expectedStatus: 'HELD_TRADE',
            expectedTxnId: trade.id,
            newOwnerId: buyerId,
            txnType: 'TRADE',
            txnId: trade.id,
            actorUserId,
            idempotencyKey: `TRADE:${trade.id}:transfer`,
          },
          { tx },
        );
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actorUserId ?? null,
            action: 'trade.settled',
            entityType: 'TRADE',
            entityId: trade.id,
            description: `${trade.reference} was settled to ${buyer.firstName} ${buyer.lastName}`,
            metadata: { buyerId, sellerId: trade.sellerId },
          },
        });
      },
    );
    // Seller: their listing sold. Buyer: they now own the receipt. Admins: settled.
    const buyerName = `${buyer.firstName} ${buyer.lastName}`;
    void this.notifications.notifyUser(trade.sellerId, {
      tenantId,
      type: 'TRADE_SOLD',
      title: 'Your trade was settled',
      body: `${trade.reference}: sold to ${buyerName}.`,
      relatedEntityType: 'trade',
      relatedEntityId: trade.id,
      data: { buyerId },
    });
    void this.notifications.notifyUser(buyerId, {
      tenantId,
      type: 'TRADE_SOLD',
      title: 'Trade settled — ownership transferred',
      body: `${trade.reference}: you now own the receipt.`,
      relatedEntityType: 'trade',
      relatedEntityId: trade.id,
      data: { sellerId: trade.sellerId },
    });
    void this.notifications.notifyTenantAdmins(tenantId, {
      type: 'TRADE_SOLD',
      title: 'Trade settled',
      body: `${trade.reference}: settled to ${buyerName}.`,
      relatedEntityType: 'trade',
      relatedEntityId: trade.id,
    });

    return {
      id: trade.id,
      reference: trade.reference,
      status: TradeStatus.SETTLED,
      newOwner: buyerName,
    };
  }

  /**
   * Take a listing down and release the goods: an admin, or the seller
   * delisting their own (FLOW-06).
   */
  async cancelTrade(
    tenantId: string,
    tradeId: string,
    actor?: { userId: string; roles: string[] },
  ) {
    const trade = await this.loadTrade(tenantId, tradeId);
    const isAdmin = !actor || actor.roles.includes('TENANT_ADMIN');
    if (!isAdmin && trade.sellerId !== actor!.userId) {
      throw new NotFoundException('Trade not found');
    }
    if (trade.status !== TradeStatus.LISTED) throw tradeNotListed(trade.status);
    const updated = await withTransition(
      this.prisma,
      (tx) =>
        tx.trade.updateMany({
          where: { id: tradeId, tenantId, status: TradeStatus.LISTED },
          data: { status: TradeStatus.CANCELLED },
        }),
      () =>
        new ConflictException({
          code: 'TRADE_NOT_LISTED',
          message:
            'This trade was settled or cancelled while your request was in flight.',
        }),
      async (tx) => {
        await this.ledger.release(
          {
            tenantId,
            heldReceiptId: trade.receiptId,
            expectedStatus: 'HELD_TRADE',
            expectedTxnId: trade.id,
            actorUserId: actor?.userId,
            idempotencyKey: `TRADE:${trade.id}:cancel-release`,
          },
          { tx },
        );
        await tx.activityLog.create({
          data: {
            tenantId,
            userId: actor?.userId ?? null,
            action: 'trade.cancelled',
            entityType: 'TRADE',
            entityId: trade.id,
            description:
              actor?.userId === trade.sellerId
                ? `${trade.reference} was delisted by the seller`
                : `${trade.reference} was cancelled`,
          },
        });
        return tx.trade.findUniqueOrThrow({ where: { id: tradeId } });
      },
    );
    void this.notifications.notifyUser(trade.sellerId, {
      tenantId,
      type: 'TRADE_CANCELLED',
      title: 'Trade cancelled',
      body: `${updated.reference} was cancelled and the receipt released back to active.`,
      relatedEntityType: 'trade',
      relatedEntityId: updated.id,
    });
    return { id: updated.id, status: updated.status };
  }

  /**
   * The marketplace (FLOW-06): open listings in the organisation, newest
   * first. Clients see every seller's; a manager sees their warehouses'.
   */
  async getListings(tenantId: string, scope: AccessScope) {
    const trades = await this.prisma.trade.findMany({
      where: {
        tenantId,
        ...OPEN_LISTING(new Date()),
        ...(scope.warehouseIds
          ? { receipt: { warehouseId: { in: scope.warehouseIds } } }
          : {}),
      },
      include: {
        receipt: {
          include: {
            commodity: { select: { name: true, unitOfMeasure: true } },
            warehouse: { select: { id: true, name: true } },
          },
        },
        seller: { select: { id: true, firstName: true, lastName: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
    return trades.map((t) => ({
      id: t.id,
      reference: t.reference,
      receiptNumber: t.receipt.receiptNumber,
      commodityName: t.receipt.commodity.name,
      unit: t.receipt.commodity.unitOfMeasure,
      warehouse: t.receipt.warehouse,
      quantity: toNum(t.quantity),
      pricePerUnit: toNum(t.pricePerUnit),
      totalPrice: toNum(t.totalPrice),
      seller: t.seller,
      status: t.status,
      expiresAt: t.expiresAt,
      createdAt: t.createdAt,
    }));
  }

  /**
   * Close listings that have lapsed and release their goods (FLOW-06). Each
   * close is conditional, so a sale racing it wins or loses cleanly.
   */
  /**
   * Closes lapsed listings and releases their goods (FLOW-06). Each listing
   * is handled on its own (B-26, R-65): one that fails is logged with its
   * id and counted, and the rest still close. Pages through every overdue
   * listing, up to MAX_PER_RUN, so a few failing rows can't hold the queue.
   */
  async expireListings(): Promise<{ expired: number; failed: string[] }> {
    const MAX_PER_RUN = 1_000;
    const now = new Date();
    let expired = 0;
    const failed: string[] = [];
    let cursor: string | undefined;
    for (let seen = 0; seen < MAX_PER_RUN; ) {
      const due = await this.prisma.trade.findMany({
        where: { status: TradeStatus.LISTED, expiresAt: { lte: now } },
        select: {
          id: true,
          tenantId: true,
          receiptId: true,
          sellerId: true,
          reference: true,
        },
        orderBy: { id: 'asc' },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!due.length) break;
      cursor = due[due.length - 1].id;
      seen += due.length;
      for (const t of due) {
        if (await this.expireOne(t, now, failed)) {
          expired += 1;
          void this.notifications.notifyUser(t.sellerId, {
            tenantId: t.tenantId,
            type: 'TRADE_CANCELLED',
            title: 'Your listing expired',
            body: `${t.reference} was not sold in time and has been taken down; the receipt is active again.`,
            relatedEntityType: 'trade',
            relatedEntityId: t.id,
          });
        }
      }
    }
    return { expired, failed };
  }

  /** Closes one lapsed listing; false if it was settled or failed. */
  private async expireOne(
    t: { id: string; tenantId: string; receiptId: string },
    now: Date,
    failed: string[],
  ): Promise<boolean> {
    const notListed = 'TRADE_NOT_LISTED';
    try {
      await withTransition(
        this.prisma,
        (tx) =>
          tx.trade.updateMany({
            where: {
              id: t.id,
              status: TradeStatus.LISTED,
              expiresAt: { lte: now },
            },
            data: { status: TradeStatus.CANCELLED },
          }),
        () =>
          new ConflictException({
            code: notListed,
            message: 'Settled or cancelled first.',
          }),
        (tx) =>
          this.ledger.release(
            {
              tenantId: t.tenantId,
              heldReceiptId: t.receiptId,
              expectedStatus: 'HELD_TRADE',
              expectedTxnId: t.id,
              idempotencyKey: `TRADE:${t.id}:expire-release`,
            },
            { tx },
          ),
      );
      return true;
    } catch (e) {
      // Settled or cancelled since it was read: nothing to do.
      const code = (e as { response?: { code?: string } })?.response?.code;
      if (e instanceof ConflictException && code === notListed) return false;
      failed.push(t.id);
      this.log.error(
        `Listing ${t.id} could not expire: ${(e as Error).message}`,
      );
      return false;
    }
  }

  async getTradeDetail(tenantId: string, id: string, scope: AccessScope) {
    const trade = await this.prisma.trade.findFirst({
      where: {
        id,
        tenantId,
        ...tradeScope(scope),
      },
      include: {
        receipt: {
          include: {
            commodity: true,
            warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
          },
        },
        seller: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
        buyer: {
          select: { id: true, firstName: true, lastName: true, email: true },
        },
      },
    });
    if (!trade) throw new NotFoundException('Trade not found');

    return {
      id: trade.id,
      reference: trade.reference,
      status: trade.status,
      quantity: toNum(trade.quantity),
      pricePerUnit: toNum(trade.pricePerUnit),
      totalPrice: toNum(trade.totalPrice),
      unit: trade.receipt.commodity.unitOfMeasure,
      expiresAt: trade.expiresAt,
      receipt: {
        id: trade.receipt.id,
        receiptNumber: trade.receipt.receiptNumber,
        commodity: trade.receipt.commodity.name,
        warehouse: trade.receipt.warehouse.name,
      },
      seller: trade.seller,
      buyer: trade.buyer,
      settledAt: trade.settledAt,
      createdAt: trade.createdAt,
      updatedAt: trade.updatedAt,
    };
  }
}
