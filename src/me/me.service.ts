import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { TxnType, WithdrawalStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { assertStrongPassword } from '../common/password-policy';
import { rangeEnd, rangeStart } from '../common/business-day';
import { toNum } from '../common/decimal';
import { WAREHOUSE_PUBLIC_SELECT } from '../common/projections';
import { InventoryQueryService } from '../inventory/inventory-query.service';
import { SecurityService } from '../security/security.service';
import {
  statusesForGroup,
  DEPOSIT_ROOT,
  PLEDGED_STATUSES,
} from '../inventory/inventory.types';
import * as bcrypt from 'bcrypt';
import { toCsv } from '../common/csv';

/** Filters of the client's transaction list and its export. */
interface TransactionFilters {
  type?: string;
  from?: string;
  to?: string;
  search?: string;
}

@Injectable()
export class MeService {
  constructor(
    private prisma: PrismaService,
    private query: InventoryQueryService,
    private security: SecurityService,
    private sessions: SessionsService,
  ) {}

  // ── transactions (client-scoped: own deposits/withdrawals/loans/trades) ──

  private async collectMyTransactions(
    tenantId: string,
    userId: string,
    opts: { fromDate?: Date; toDate?: Date } = {},
  ) {
    const { fromDate, toDate } = opts;
    const dateFilter =
      fromDate || toDate
        ? {
            createdAt: {
              ...(fromDate ? { gte: fromDate } : {}),
              ...(toDate ? { lte: toDate } : {}),
            },
          }
        : {};

    // API-06: rows name their warehouse and commodity.
    const whName = { select: { name: true } } as const;
    const lot = { include: { commodity: true, warehouse: whName } } as const;

    const [deposits, withdrawals, loans, trades, pledges, releases] =
      await Promise.all([
        this.prisma.receipt.findMany({
          where: {
            tenantId,
            clientId: userId,
            ...DEPOSIT_ROOT,
            ...dateFilter,
          },
          include: { commodity: true, warehouse: whName },
        }),
        this.prisma.withdrawal.findMany({
          where: { tenantId, clientId: userId, ...dateFilter },
          include: { receipt: lot },
        }),
        this.prisma.loan.findMany({
          where: { tenantId, clientId: userId, ...dateFilter },
          include: {
            receipt: lot,
            financier: { select: { name: true } },
          },
        }),
        this.prisma.trade.findMany({
          where: {
            tenantId,
            OR: [{ sellerId: userId }, { buyerId: userId }],
            ...dateFilter,
          },
          include: { receipt: lot },
        }),
        // Pledges and release requests are transactions too (FLOW-05).
        this.prisma.pledge.findMany({
          where: { tenantId, clientId: userId, ...dateFilter },
          include: {
            receipt: lot,
            warehouse: whName,
            financierOrg: { select: { name: true } },
          },
        }),
        this.prisma.releaseRequest.findMany({
          where: { tenantId, clientId: userId, ...dateFilter },
          include: {
            financierOrg: { select: { name: true } },
            lines: { include: { receipt: lot } },
          },
        }),
      ]);

    return [
      ...deposits.map((r) => ({
        id: r.id,
        type: 'DEPOSIT' as const,
        reference: r.receiptNumber,
        status: r.status,
        commodity: r.commodity.name,
        commodityId: r.commodityId,
        unit: r.commodity.unitOfMeasure,
        quantity: Number(r.quantity),
        receiptId: r.id,
        receiptNumber: r.receiptNumber,
        warehouseId: r.warehouseId,
        warehouseName: r.warehouse.name,
        date: r.createdAt,
      })),
      ...withdrawals.map((w) => ({
        id: w.id,
        type: 'WITHDRAWAL' as const,
        reference: w.reference,
        status: w.status,
        commodity: w.receipt.commodity.name,
        commodityId: w.receipt.commodityId,
        unit: w.receipt.commodity.unitOfMeasure,
        quantity: Number(w.quantity),
        receiptId: w.receiptId,
        receiptNumber: w.receipt.receiptNumber,
        warehouseId: w.receipt.warehouseId,
        warehouseName: w.receipt.warehouse.name,
        date: w.createdAt,
      })),
      ...loans.map((l) => ({
        id: l.id,
        type: 'LOAN' as const,
        reference: l.reference,
        status: l.status,
        commodity: l.receipt.commodity.name,
        commodityId: l.receipt.commodityId,
        unit: l.receipt.commodity.unitOfMeasure,
        quantity: Number(l.receipt.quantity),
        receiptId: l.receiptId,
        receiptNumber: l.receipt.receiptNumber,
        warehouseId: l.receipt.warehouseId,
        warehouseName: l.receipt.warehouse.name,
        counterparty: l.financier.name,
        date: l.createdAt,
      })),
      ...trades.map((t) => ({
        id: t.id,
        type: 'TRADE' as const,
        reference: t.reference,
        status: t.status,
        commodity: t.receipt.commodity.name,
        commodityId: t.receipt.commodityId,
        unit: t.receipt.commodity.unitOfMeasure,
        quantity: Number(t.quantity),
        receiptId: t.receiptId,
        receiptNumber: t.receipt.receiptNumber,
        warehouseId: t.receipt.warehouseId,
        warehouseName: t.receipt.warehouse.name,
        counterparty: t.sellerId === userId ? 'SELL' : 'BUY',
        date: t.createdAt,
      })),
      ...pledges.map((pl) => ({
        id: pl.id,
        type: 'PLEDGE' as const,
        // Pledges have no reference of their own; the receipt names them.
        reference: pl.receipt.receiptNumber,
        status: pl.status,
        commodity: pl.receipt.commodity.name,
        commodityId: pl.receipt.commodityId,
        unit: pl.unit,
        quantity: Number(pl.quantity),
        receiptId: pl.receiptId,
        receiptNumber: pl.receipt.receiptNumber,
        warehouseId: pl.warehouseId,
        warehouseName: pl.warehouse.name,
        counterparty: pl.financierOrg.name,
        date: pl.createdAt,
      })),
      ...releases.map((rr) => {
        const first = rr.lines[0]?.receipt;
        return {
          id: rr.id,
          type: 'RELEASE' as const,
          reference: first?.receiptNumber ?? rr.id,
          status: rr.status,
          commodity: first?.commodity.name ?? '',
          commodityId: first?.commodityId ?? null,
          unit: first?.commodity.unitOfMeasure ?? '',
          quantity: rr.lines.reduce((n, l) => n + Number(l.quantity), 0),
          receiptId: first?.id ?? null,
          receiptNumber: first?.receiptNumber ?? null,
          warehouseId: first?.warehouseId ?? null,
          warehouseName: first?.warehouse.name ?? null,
          counterparty: rr.financierOrg.name,
          date: rr.createdAt,
        };
      }),
    ].sort((a, b) => b.date.getTime() - a.date.getTime());
  }

  async listTransactions(
    tenantId: string,
    userId: string,
    opts: TransactionFilters & { page?: string; limit?: string },
  ) {
    const items = await this.filteredTransactions(tenantId, userId, opts);
    const page = Math.max(1, parseInt(opts.page || '1', 10));
    const limit = Math.min(200, Math.max(1, parseInt(opts.limit || '20', 10)));
    const total = items.length;
    return {
      data: items.slice((page - 1) * limit, page * limit),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** The caller's transactions matching the list's filters, newest first. */
  private async filteredTransactions(
    tenantId: string,
    userId: string,
    opts: TransactionFilters,
  ) {
    let items = await this.collectMyTransactions(tenantId, userId, {
      // Plain dates are whole Lagos days, both ends included (R-10).
      fromDate: opts.from ? rangeStart(opts.from) : undefined,
      toDate: opts.to ? rangeEnd(opts.to) : undefined,
    });

    // PLEDGE now means pledges to banks; legacy loans are LOAN (FLOW-05).
    const want = (opts.type ?? '').toUpperCase();
    if (want) items = items.filter((i) => i.type === want);
    if (opts.search) {
      const q = opts.search.toLowerCase();
      items = items.filter(
        (i) =>
          i.reference.toLowerCase().includes(q) ||
          i.commodity.toLowerCase().includes(q),
      );
    }
    return items;
  }

  /**
   * The client's transactions as a CSV file (FLOW-10): every row the list
   * would show for these filters, not one page.
   */
  async exportTransactions(
    tenantId: string,
    userId: string,
    opts: TransactionFilters,
  ) {
    const data = await this.filteredTransactions(tenantId, userId, opts);
    return toCsv(
      [
        { header: 'Date', value: (r) => r.date },
        { header: 'Type', value: (r) => r.type },
        { header: 'Reference', value: (r) => r.reference },
        { header: 'Status', value: (r) => r.status },
        { header: 'Commodity', value: (r) => r.commodity },
        { header: 'Quantity', value: (r) => r.quantity },
        { header: 'Unit', value: (r) => r.unit },
        { header: 'Warehouse', value: (r) => r.warehouseName },
        { header: 'Receipt', value: (r) => r.receiptNumber },
        { header: 'Counterparty', value: (r) => r.counterparty ?? '' },
      ],
      data,
    );
  }

  async getTransactionDetail(
    tenantId: string,
    userId: string,
    type: string,
    id: string,
  ) {
    const t = type.toUpperCase();

    if (t === 'PLEDGE') {
      const pl = await this.prisma.pledge.findFirst({
        where: { id, tenantId, clientId: userId },
        include: {
          receipt: {
            include: {
              commodity: true,
              warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
            },
          },
          financierOrg: { select: { id: true, name: true, logoUrl: true } },
        },
      });
      if (!pl) throw new NotFoundException('Transaction not found');
      return {
        type: 'PLEDGE',
        record: pl,
        receiptLineage: await this.query
          .getReceiptDetail(tenantId, pl.heldReceiptId ?? pl.receiptId)
          .catch(() => null),
        ledgerTrail: await this.query
          .getTransactionDetail(tenantId, TxnType.PLEDGE, pl.id, {
            ownerId: userId,
          })
          .catch(() => null),
      };
    }

    if (t === 'RELEASE') {
      const rr = await this.prisma.releaseRequest.findFirst({
        where: { id, tenantId, clientId: userId },
        include: {
          financierOrg: { select: { id: true, name: true, logoUrl: true } },
          lines: {
            include: {
              receipt: { include: { commodity: true } },
              lien: {
                select: { id: true, status: true, remainingQuantity: true },
              },
            },
          },
        },
      });
      if (!rr) throw new NotFoundException('Transaction not found');
      return {
        type: 'RELEASE',
        record: rr,
        receiptLineage: null,
        ledgerTrail: null,
      };
    }

    if (t === 'DEPOSIT') {
      const r = await this.prisma.receipt.findFirst({
        where: { id, tenantId, clientId: userId },
        select: { id: true },
      });
      if (!r) throw new NotFoundException('Transaction not found');
      return {
        type: 'DEPOSIT',
        ...(await this.query.getReceiptDetail(tenantId, id)),
      };
    }

    if (t === 'WITHDRAWAL') {
      const w = await this.prisma.withdrawal.findFirst({
        where: { id, tenantId, clientId: userId },
        include: {
          receipt: {
            include: {
              commodity: true,
              warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
            },
          },
        },
      });
      if (!w) throw new NotFoundException('Transaction not found');
      return {
        type: 'WITHDRAWAL',
        // Amounts as numbers, as before (DATA-01).
        record: {
          ...w,
          quantity: toNum(w.quantity),
          storageFee: toNum(w.storageFee),
          handlingFee: toNum(w.handlingFee),
          totalFee: toNum(w.totalFee),
          paidAmount: toNum(w.paidAmount),
          lateFee: toNum(w.lateFee),
        },
        receiptLineage: await this.query
          .getReceiptDetail(tenantId, w.receiptId)
          .catch(() => null),
        ledgerTrail: await this.query
          .getTransactionDetail(tenantId, TxnType.WITHDRAWAL, w.id)
          .catch(() => null),
      };
    }

    if (t === 'LOAN') {
      const l = await this.prisma.loan.findFirst({
        where: { id, tenantId, clientId: userId },
        include: {
          receipt: {
            include: {
              commodity: true,
              warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
            },
          },
          financier: { select: { id: true, name: true } },
        },
      });
      if (!l) throw new NotFoundException('Transaction not found');
      return {
        type: 'LOAN',
        record: {
          ...l,
          amount: toNum(l.amount),
          interestRate: toNum(l.interestRate),
          totalInterest: toNum(l.totalInterest),
          monthlyPayment: toNum(l.monthlyPayment),
        },
        receiptLineage: await this.query
          .getReceiptDetail(tenantId, l.receiptId)
          .catch(() => null),
        ledgerTrail: await this.query
          .getTransactionDetail(tenantId, TxnType.LOAN, l.id)
          .catch(() => null),
      };
    }

    if (t === 'TRADE') {
      const tr = await this.prisma.trade.findFirst({
        where: {
          id,
          tenantId,
          OR: [{ sellerId: userId }, { buyerId: userId }],
        },
        include: {
          receipt: {
            include: {
              commodity: true,
              warehouse: { select: WAREHOUSE_PUBLIC_SELECT },
            },
          },
          seller: { select: { id: true, firstName: true, lastName: true } },
          buyer: { select: { id: true, firstName: true, lastName: true } },
        },
      });
      if (!tr) throw new NotFoundException('Transaction not found');
      // Each party sees their own side only (EXP-06): the seller the lot
      // they sold, the buyer the receipt the trade created for them.
      const ownReceiptId =
        tr.sellerId === userId
          ? tr.receiptId
          : (
              await this.prisma.receipt.findFirst({
                where: {
                  tenantId,
                  clientId: userId,
                  parentReceiptId: null,
                  sourceTxnType: TxnType.TRADE,
                  sourceTxnId: tr.id,
                },
                select: { id: true },
              })
            )?.id;
      return {
        type: 'TRADE',
        record: {
          ...tr,
          quantity: toNum(tr.quantity),
          pricePerUnit: toNum(tr.pricePerUnit),
          totalPrice: toNum(tr.totalPrice),
        },
        receiptLineage: ownReceiptId
          ? await this.query
              .getReceiptDetail(tenantId, ownReceiptId)
              .catch(() => null)
          : null,
        ledgerTrail: await this.query
          .getTransactionDetail(tenantId, TxnType.TRADE, tr.id, {
            ownerId: userId,
          })
          .catch(() => null),
      };
    }

    throw new BadRequestException(`Unknown transaction type: ${type}`);
  }

  // ── transaction-report stats (client-scoped) ─────────────────────────────

  async getTransactionStats(tenantId: string, userId: string) {
    const [deposits, withdrawals, loans, trades, dispatches, pledges] =
      await Promise.all([
        this.prisma.receipt.count({
          where: { tenantId, clientId: userId, ...DEPOSIT_ROOT },
        }),
        this.prisma.withdrawal.count({
          where: { tenantId, clientId: userId },
        }),
        this.prisma.loan.count({ where: { tenantId, clientId: userId } }),
        this.prisma.trade.count({
          where: {
            tenantId,
            OR: [{ sellerId: userId }, { buyerId: userId }],
          },
        }),
        this.prisma.withdrawal.count({
          where: {
            tenantId,
            clientId: userId,
            status: WithdrawalStatus.COMPLETED,
          },
        }),
        this.prisma.pledge.count({ where: { tenantId, clientId: userId } }),
      ]);
    return {
      totalTransactions: deposits + withdrawals + loans + trades + pledges,
      withdrawals,
      deposits,
      // Pledges to banks (FLOW-05); `loans` are the legacy /loans records.
      pledges,
      loans,
      dispatches,
    };
  }

  /**
   * Client dashboard summary — same shape as the WM/TA dashboards
   * (totalCommodity is a per-unit + per-commodity breakdown, deltas are live),
   * but scoped to the logged-in client's OWN receipts/transactions rather than
   * by warehouse.
   */
  async getDashboard(tenantId: string, userId: string) {
    const twoMo = new Date();
    twoMo.setMonth(twoMo.getMonth() - 2);
    const liened = statusesForGroup('LIENED');
    const pendingW = [
      WithdrawalStatus.PENDING_PAYMENT,
      WithdrawalStatus.PAID_PENDING_APPROVAL,
    ];

    const [
      totalReceipts,
      totalReceiptsDelta,
      activeByCommodity,
      activeByCommodityDelta,
      underLien,
      lienDelta,
      pendingWithdrawal,
      pendingWithdrawalDelta,
      statusActive,
      statusLiened,
      statusCancelled,
      commodities,
      recentDeposits,
      recentWithdrawals,
      recentLoans,
      recentTrades,
    ] = await Promise.all([
      // "Total Receipts" is the user-facing card — it should match the
      // "All" tab on the receipt-management page, which excludes SPLIT
      // internal nodes (superseded parents that exist only as bookkeeping
      // links to their children). Without this filter Prosper sees +1
      // every time a withdrawal splits one of his deposits, even though
      // the parent isn't a separate receipt from his perspective.
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { notIn: ['SPLIT'] },
        },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { notIn: ['SPLIT'] },
          createdAt: { gte: twoMo },
        },
      }),
      this.prisma.receipt.groupBy({
        by: ['commodityId'],
        where: { tenantId, clientId: userId, status: 'ACTIVE' },
        _sum: { quantity: true },
      }),
      this.prisma.receipt.groupBy({
        by: ['commodityId'],
        where: {
          tenantId,
          clientId: userId,
          status: 'ACTIVE',
          createdAt: { gte: twoMo },
        },
        _sum: { quantity: true },
      }),
      this.prisma.receipt.count({
        where: { tenantId, clientId: userId, status: { in: liened } },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: liened },
          createdAt: { gte: twoMo },
        },
      }),
      this.prisma.withdrawal.count({
        where: { tenantId, clientId: userId, status: { in: pendingW } },
      }),
      this.prisma.withdrawal.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: pendingW },
          createdAt: { gte: twoMo },
        },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: statusesForGroup('ACTIVE') },
        },
      }),
      this.prisma.receipt.count({
        where: { tenantId, clientId: userId, status: { in: liened } },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: statusesForGroup('CANCELLED') },
        },
      }),
      this.prisma.commodity.findMany({
        where: { tenantId },
        select: { id: true, name: true, unitOfMeasure: true },
      }),
      this.prisma.receipt.findMany({
        where: { tenantId, clientId: userId, ...DEPOSIT_ROOT },
        include: { commodity: { select: { name: true } } },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      this.prisma.withdrawal.findMany({
        where: { tenantId, clientId: userId },
        include: { receipt: { include: { commodity: true } } },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      this.prisma.loan.findMany({
        where: { tenantId, clientId: userId },
        include: { receipt: { include: { commodity: true } } },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      this.prisma.trade.findMany({
        where: {
          tenantId,
          OR: [{ sellerId: userId }, { buyerId: userId }],
        },
        include: { receipt: { include: { commodity: true } } },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
    ]);

    const [
      activeReceipts,
      activeReceiptsDelta,
      totalPledged,
      totalPledgedDelta,
      sysDeposits,
      sysWithdrawals,
    ] = await Promise.all([
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: 'ACTIVE',
          approvalStatus: 'APPROVED',
          isParent: false,
        },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: 'ACTIVE',
          approvalStatus: 'APPROVED',
          isParent: false,
          createdAt: { gte: twoMo },
        },
      }),
      // Pledged: pledges awaiting a bank, liens, and legacy loans (FLOW-05).
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: [...PLEDGED_STATUSES, 'HELD_LOAN'] },
        },
      }),
      this.prisma.receipt.count({
        where: {
          tenantId,
          clientId: userId,
          status: { in: [...PLEDGED_STATUSES, 'HELD_LOAN'] },
          createdAt: { gte: twoMo },
        },
      }),
      this.prisma.receipt.count({
        where: { tenantId, clientId: userId, ...DEPOSIT_ROOT },
      }),
      this.prisma.withdrawal.count({
        where: { tenantId, clientId: userId },
      }),
    ]);

    const commById = new Map(commodities.map((c) => [c.id, c]));
    const sumByUnit = (
      rows: { commodityId: string; _sum: { quantity: any } }[],
    ) => {
      const m = new Map<string, number>();
      for (const r of rows) {
        const c = commById.get(r.commodityId);
        if (!c) continue;
        m.set(
          c.unitOfMeasure,
          (m.get(c.unitOfMeasure) ?? 0) + Number(r._sum.quantity ?? 0),
        );
      }
      return [...m.entries()].map(([unit, quantity]) => ({ unit, quantity }));
    };
    const byCommodity = activeByCommodity.flatMap((g) => {
      const c = commById.get(g.commodityId);
      return c
        ? [
            {
              commodityId: c.id,
              name: c.name,
              unit: c.unitOfMeasure,
              quantity: Number(g._sum.quantity ?? 0),
            },
          ]
        : [];
    });

    const recent = [
      ...recentDeposits.map((r) => ({
        id: r.id,
        type: 'DEPOSIT' as const,
        reference: r.receiptNumber,
        status: r.status,
        commodity: r.commodity.name,
        quantity: Number(r.quantity),
        receiptId: r.id,
        receiptNumber: r.receiptNumber,
        date: r.createdAt,
      })),
      ...recentWithdrawals.map((w) => ({
        id: w.id,
        type: 'WITHDRAWAL' as const,
        reference: w.reference,
        status: w.status,
        commodity: w.receipt.commodity.name,
        quantity: Number(w.quantity),
        receiptId: w.receiptId,
        receiptNumber: w.receipt.receiptNumber,
        date: w.createdAt,
      })),
      ...recentLoans.map((l) => ({
        id: l.id,
        type: 'LOAN' as const,
        reference: l.reference,
        status: l.status,
        commodity: l.receipt.commodity.name,
        quantity: Number(l.receipt.quantity),
        receiptId: l.receiptId,
        receiptNumber: l.receipt.receiptNumber,
        date: l.createdAt,
      })),
      ...recentTrades.map((t) => ({
        id: t.id,
        type: 'TRADE' as const,
        reference: t.reference,
        status: t.status,
        commodity: t.receipt.commodity.name,
        quantity: Number(t.quantity),
        receiptId: t.receiptId,
        receiptNumber: t.receipt.receiptNumber,
        date: t.createdAt,
      })),
    ]
      .sort((a, b) => b.date.getTime() - a.date.getTime())
      .slice(0, 8);

    return {
      cards: {
        totalReceipts: {
          value: totalReceipts,
          deltaLast2Months: totalReceiptsDelta,
        },
        activeReceipts: {
          value: activeReceipts,
          deltaLast2Months: activeReceiptsDelta,
        },
        totalCommodity: {
          byUnit: sumByUnit(activeByCommodity),
          byCommodity,
          deltaByUnit: sumByUnit(activeByCommodityDelta),
        },
        underLien: { value: underLien, deltaLast2Months: lienDelta },
        totalPledged: {
          value: totalPledged,
          deltaLast2Months: totalPledgedDelta,
        },
        pendingWithdrawal: {
          value: pendingWithdrawal,
          deltaLast2Months: pendingWithdrawalDelta,
        },
        // Currency value is not yet computable (no price source per commodity);
        // returned as 0 so the card renders without inventing a number.
        totalValueNgn: { value: 0, deltaLast2Months: 0, currency: 'NGN' },
      },
      systemStatus: {
        totalDeposits: sysDeposits,
        totalWithdrawals: sysWithdrawals,
      },
      receiptStatusOverview: {
        active: statusActive,
        liened: statusLiened,
        cancelled: statusCancelled,
      },
      storageDistribution: activeByCommodity.flatMap((g) => {
        const c = commById.get(g.commodityId);
        return c
          ? [
              {
                commodity: c.name,
                unit: c.unitOfMeasure,
                quantity: Number(g._sum.quantity ?? 0),
              },
            ]
          : [];
      }),
      recentActivities: recent,
    };
  }

  async getProfile(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        firstName: true,
        lastName: true,
        middleName: true,
        phoneNumber: true,
        gender: true,
        dateOfBirth: true,
        residentialAddress: true,
        contactEmail: true,
        profilePhotoUrl: true,
        managerCode: true,
        status: true,
        permissions: true,
        notificationPrefs: true,
        createdAt: true,
        roles: { include: { role: { select: { name: true } } } },
        // Project the security posture so the FE can branch the transaction
        // submit forms. We expose `transactionPinSet` as a boolean (never the
        // hash itself) so the settings page can render "Set PIN" vs
        // "Change / Clear PIN" without leaking the hash.
        twoFactorEnabled: true,
        twoFactorEnabledAt: true,
        transactionPinHash: true,
        transactionPinUpdatedAt: true,
      },
    });
    if (!user) return null;
    const { transactionPinHash, ...rest } = user;
    return {
      ...rest,
      transactionPinSet: !!transactionPinHash,
    };
  }

  // ── inventory selection (warehouse → commodity → receipt cascade) ────────

  /** Distinct warehouses where the client holds eligible (ACTIVE+APPROVED) inventory. */
  async getInventoryWarehouses(tenantId: string, userId: string) {
    const groups = await this.prisma.receipt.groupBy({
      by: ['warehouseId'],
      where: {
        tenantId,
        clientId: userId,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        isParent: false,
      },
      _count: { _all: true },
    });
    if (!groups.length) return [];
    const warehouses = await this.prisma.warehouse.findMany({
      where: { id: { in: groups.map((g) => g.warehouseId) } },
      select: { id: true, name: true, location: true, code: true },
    });
    const countById = new Map(groups.map((g) => [g.warehouseId, g._count._all]));
    return warehouses.map((w) => ({
      ...w,
      eligibleReceiptCount: countById.get(w.id) ?? 0,
    }));
  }

  /** Distinct commodities the client holds (eligible) in the chosen warehouse. */
  async getInventoryCommodities(
    tenantId: string,
    userId: string,
    warehouseId: string,
  ) {
    const groups = await this.prisma.receipt.groupBy({
      by: ['commodityId'],
      where: {
        tenantId,
        clientId: userId,
        warehouseId,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        isParent: false,
      },
      _sum: { quantity: true },
      _count: { _all: true },
    });
    if (!groups.length) return [];
    const commodities = await this.prisma.commodity.findMany({
      where: { id: { in: groups.map((g) => g.commodityId) } },
      select: { id: true, name: true, unitOfMeasure: true, code: true },
    });
    const byId = new Map(commodities.map((c) => [c.id, c]));
    return groups.flatMap((g) => {
      const c = byId.get(g.commodityId);
      return c
        ? [
            {
              id: c.id,
              name: c.name,
              code: c.code,
              unit: c.unitOfMeasure,
              eligibleQuantity: Number(g._sum.quantity ?? 0),
              eligibleReceiptCount: g._count._all,
            },
          ]
        : [];
    });
  }

  // ── activity trend (powers the 1Y/6M/3M/1M chart) ────────────────────────

  async getActivityTrend(
    tenantId: string,
    userId: string,
    range: '7d' | '1m' | '3m' | '6m' | '1y',
  ) {
    const startDate = new Date();
    switch (range) {
      case '7d': startDate.setDate(startDate.getDate() - 7); break;
      case '1m': startDate.setMonth(startDate.getMonth() - 1); break;
      case '3m': startDate.setMonth(startDate.getMonth() - 3); break;
      case '6m': startDate.setMonth(startDate.getMonth() - 6); break;
      case '1y': default: startDate.setFullYear(startDate.getFullYear() - 1);
    }

    const [deposits, withdrawals, loans, trades] = await Promise.all([
      this.prisma.receipt.findMany({
        where: {
          tenantId,
          clientId: userId,
          ...DEPOSIT_ROOT,
          createdAt: { gte: startDate },
        },
        select: { createdAt: true },
      }),
      this.prisma.withdrawal.findMany({
        where: { tenantId, clientId: userId, createdAt: { gte: startDate } },
        select: { createdAt: true },
      }),
      this.prisma.loan.findMany({
        where: { tenantId, clientId: userId, createdAt: { gte: startDate } },
        select: { createdAt: true },
      }),
      this.prisma.trade.findMany({
        where: {
          tenantId,
          OR: [{ sellerId: userId }, { buyerId: userId }],
          createdAt: { gte: startDate },
        },
        select: { createdAt: true },
      }),
    ]);

    // Day-level bucket for shorter ranges, month-level for >= 3m.
    const monthlyish = range === '3m' || range === '6m' || range === '1y';
    const key = (d: Date) =>
      monthlyish
        ? `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
        : d.toISOString().split('T')[0];

    const map = new Map<
      string,
      { bucket: string; deposits: number; withdrawals: number; loans: number; trades: number }
    >();
    const bump = (d: Date, field: 'deposits' | 'withdrawals' | 'loans' | 'trades') => {
      const k = key(d);
      if (!map.has(k))
        map.set(k, { bucket: k, deposits: 0, withdrawals: 0, loans: 0, trades: 0 });
      map.get(k)![field] += 1;
    };
    for (const r of deposits) bump(r.createdAt, 'deposits');
    for (const w of withdrawals) bump(w.createdAt, 'withdrawals');
    for (const l of loans) bump(l.createdAt, 'loans');
    for (const t of trades) bump(t.createdAt, 'trades');

    const series = [...map.values()].sort((a, b) => a.bucket.localeCompare(b.bucket));
    const total = series.reduce(
      (n, s) => n + s.deposits + s.withdrawals + s.loans + s.trades,
      0,
    );
    return { range, granularity: monthlyish ? 'month' : 'day', total, series };
  }

  // The old `updateProfile` on this service was removed when PATCH /me was
  // unified onto UsersService.updateMe (the canonical profile-update path
  // with DTO validation, photo-URL whitelist, and ClientProfile mirror).
  // If you need a "/me" alternative for something the canonical path
  // doesn't cover, add it here — but for the standard profile fields,
  // the controller now delegates straight to UsersService.

  /**
   * In-app password rotation. Gated by THREE proofs (same shape as
   * UsersService.changePassword — single source of truth for this rule):
   *   1. Current password — session-thief check.
   *   2. OTP delivered to contactEmail — proof-of-mailbox-control. This is
   *      the gate that stops a WM on a shared kiosk from silently rotating
   *      the client's password. Required regardless of 2FA setting.
   *   3. New-password strength + not-same-as-current.
   */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    otp: string,
    /** The session making the change: it stays signed in. */
    keepSessionId?: string,
  ) {
    if (!currentPassword || !newPassword) {
      throw new BadRequestException(
        'currentPassword and newPassword are required',
      );
    }
    if (!otp) {
      throw new BadRequestException(
        'OTP is required to change password. Request one via POST /me/transactions/request-otp { purpose: "CHANGE_PASSWORD" }.',
      );
    }

    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, password: true },
    });
    if (!user) throw new NotFoundException('User not found');

    const isMatch = await bcrypt.compare(currentPassword, user.password);
    if (!isMatch) {
      // 403, not 401: the FE treats any 401 outside /auth/* as an expired
      // session and signs the user out.
      throw new ForbiddenException({
        code: 'PASSWORD_INCORRECT',
        message: 'Current password is incorrect',
      });
    }

    if (newPassword === currentPassword) {
      throw new BadRequestException(
        'New password must be different from the current password',
      );
    }

    assertStrongPassword(newPassword);

    // OTP check is last so we don't burn an attempt against a request that
    // would have failed for password/format reasons anyway.
    await this.security.consumeOtp({
      userId,
      code: otp,
      purpose: 'CHANGE_PASSWORD',
    });

    const hashed = await bcrypt.hash(newPassword, 10);
    // Every other session ends: whoever knew the old password is signed
    // out (AUTH-01).
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: userId },
        data: { password: hashed },
      }),
      this.sessions.endAllFor([userId], 'PASSWORD_CHANGED', {
        keep: keepSessionId,
      }),
    ]);
    this.security.notifyOwner(
      userId,
      'PASSWORD_CHANGED',
      'Your password was changed',
      'Every other device signed in to your account was signed out.',
    );

    return { message: 'Password changed successfully' };
  }

  async updateNotificationPrefs(
    userId: string,
    prefs: { email?: boolean; sms?: boolean; inApp?: boolean },
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new NotFoundException('User not found');

    // Copy only the flags that were sent, so an omitted flag keeps its value.
    const updated = {
      ...((user.notificationPrefs as Record<string, boolean>) ?? {}),
    };
    if (prefs.email !== undefined) updated.email = prefs.email;
    if (prefs.sms !== undefined) updated.sms = prefs.sms;
    if (prefs.inApp !== undefined) updated.inApp = prefs.inApp;

    return this.prisma.user.update({
      where: { id: userId },
      data: { notificationPrefs: updated },
      select: { id: true, notificationPrefs: true },
    });
  }
}
