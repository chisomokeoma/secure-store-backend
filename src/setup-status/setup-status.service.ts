import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { CommodityPricesService } from '../commodity-prices/commodity-prices.service';
import { PaymentSettingsService } from '../payment-settings/payment-settings.service';

export interface SetupItem {
  key:
    | 'warehouses'
    | 'commodities'
    | 'feePolicies'
    | 'paymentAccount'
    | 'referencePrices'
    | 'managers'
    | 'deskCredentials';
  done: boolean;
  /** What's missing, by count or by name. */
  [detail: string]: unknown;
}

/**
 * What a tenant admin still has to set up before operations work (R-38,
 * your F-21). Each item says whether it's done and what's missing:
 *
 * - warehouses: at least one active;
 * - commodities: at least one, each with grading parameters;
 * - feePolicies: every commodity a warehouse accepts is priced by a policy,
 *   or deposits there are refused (STORAGE_FEE_POLICY_MISSING);
 * - paymentAccount: clients see where to pay at every warehouse;
 * - referencePrices: every commodity has a current price, or valuations
 *   stay blank;
 * - managers: every active warehouse has a manager who has set a PIN (the
 *   desk sign-in needs one);
 * - deskCredentials: every active warehouse has a desk sign-in.
 */
@Injectable()
export class SetupStatusService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly prices: CommodityPricesService,
    private readonly payments: PaymentSettingsService,
  ) {}

  async status(tenantId: string) {
    const [warehouses, commodities, accepted, policies, settings, prices] =
      await Promise.all([
        this.prisma.warehouse.findMany({
          where: { tenantId, status: 'ACTIVE' },
          select: {
            id: true,
            name: true,
            email: true,
            managerAssignments: {
              where: { unassignedAt: null, manager: { status: 'ACTIVE' } },
              select: {
                manager: { select: { transactionPinHash: true } },
              },
            },
          },
        }),
        this.prisma.commodity.findMany({
          where: { tenantId },
          select: {
            id: true,
            name: true,
            _count: { select: { gradingParameters: true } },
          },
        }),
        this.prisma.warehouseCommodity.findMany({
          where: { tenantId, warehouse: { status: 'ACTIVE' } },
          select: {
            warehouseId: true,
            commodityId: true,
            warehouse: { select: { name: true } },
            commodity: { select: { name: true } },
          },
        }),
        this.prisma.storageFeePolicy.findMany({
          where: { tenantId, isActive: true },
          select: { warehouseId: true, commodityId: true },
        }),
        this.payments.getSettings(tenantId),
        this.prices.listReferencePrices(tenantId),
      ]);

    const priced = (warehouseId: string, commodityId: string) =>
      policies.some(
        (p) =>
          (p.warehouseId === null || p.warehouseId === warehouseId) &&
          (p.commodityId === null || p.commodityId === commodityId),
      );
    const unpricedPairs = accepted
      .filter((a) => !priced(a.warehouseId, a.commodityId))
      .map((a) => ({
        warehouseId: a.warehouseId,
        warehouse: a.warehouse.name,
        commodityId: a.commodityId,
        commodity: a.commodity.name,
      }));
    // Without a commodity id the price list is the per-commodity summary.
    const unpricedCommodities =
      'unpriced' in prices ? (prices.unpriced ?? 0) : 0;
    const activeIds = new Set(warehouses.map((w) => w.id));
    const withoutPaymentAccount = settings.warehouses
      .filter((w) => activeIds.has(w.id) && !w.effective)
      .map((w) => ({ id: w.id, name: w.name }));
    const withoutGrading = commodities
      .filter((c) => c._count.gradingParameters === 0)
      .map((c) => ({ id: c.id, name: c.name }));
    const withoutDeskManager = warehouses
      .filter(
        (w) => !w.managerAssignments.some((a) => a.manager.transactionPinHash),
      )
      .map((w) => ({ id: w.id, name: w.name }));
    const withoutDesk = warehouses
      .filter((w) => !w.email)
      .map((w) => ({ id: w.id, name: w.name }));

    const items: SetupItem[] = [
      {
        key: 'warehouses',
        done: warehouses.length > 0,
        active: warehouses.length,
      },
      {
        key: 'commodities',
        done: commodities.length > 0 && withoutGrading.length === 0,
        total: commodities.length,
        withoutGrading,
      },
      {
        key: 'feePolicies',
        done: unpricedPairs.length === 0,
        unpriced: unpricedPairs,
      },
      {
        key: 'paymentAccount',
        done: warehouses.length > 0 && withoutPaymentAccount.length === 0,
        warehousesWithout: withoutPaymentAccount,
      },
      {
        key: 'referencePrices',
        done: commodities.length > 0 && unpricedCommodities === 0,
        unpriced: unpricedCommodities,
      },
      {
        key: 'managers',
        done: warehouses.length > 0 && withoutDeskManager.length === 0,
        warehousesWithoutManagerWithPin: withoutDeskManager,
      },
      {
        key: 'deskCredentials',
        done: warehouses.length > 0 && withoutDesk.length === 0,
        warehousesWithout: withoutDesk,
      },
    ];
    return { complete: items.every((i) => i.done), items };
  }
}
