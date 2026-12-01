import {
  Injectable,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { contains, pageParams, searchWords } from '../common/pagination';
import { StorageService } from '../storage/storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { CommodityPricesService } from '../commodity-prices/commodity-prices.service';
import { LienStatus, Prisma, WarehouseLinkStatus } from '@prisma/client';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import { withSerializableTx } from '../inventory/inventory.tx';
import { rejectPendingPledges } from '../pledges/pledge-transitions';
import { assertFinancierOrgUsable } from '../financier/financier-org-status';

/**
 * Warehouse-onboarding lifecycle (Q3 = TA-approved).
 *
 * Flow:
 *   1. Financier user submits onboarding: uploads signed agreement PDF,
 *      picks a warehouse from `available` → row created with status=PENDING.
 *      Notification fires to all Tenant Admins.
 *   2. TA reviews in the Onboarding Requests queue, clicks Approve or
 *      Reject-with-reason.
 *      - Approve → status=ACTIVE, `signedAt` = now, `decidedBy` = TA.
 *        From now on the financier appears in the "financiers for this
 *        warehouse" dropdown for clients pledging at that warehouse.
 *      - Reject → status=OFFBOARDED with `decisionReason` capturing the
 *        rejection text. Semantic note: we deliberately fold "rejected"
 *        into OFFBOARDED because the FE enum only has three states
 *        (PENDING/ACTIVE/OFFBOARDED). A rejected onboarding shows in the
 *        financier's history as "Offboarded — <reason>". Financier can
 *        re-submit later; each submission is a fresh row.
 *   3. Financier can offboard an ACTIVE link at any time, but ONLY when
 *      no active liens exist in that warehouse for this financier
 *      (§3.2 in the spec; matches the FE offboard button being disabled
 *      when lienedValue > 0).
 *
 * Concurrency: two financier users of the same org clicking Onboard on
 * the same warehouse race — we handle with a pre-check + rely on the
 * app-level "no non-OFFBOARDED row exists" invariant. A stronger DB
 * constraint (partial unique index) is a v2 hardening.
 */
@Injectable()
export class WarehouseLinksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly commodityPrices: CommodityPricesService,
    private readonly storage: StorageService,
    private readonly ledger: InventoryLedgerService,
  ) {}

  /**
   * Guards the caller has an active FinancierOrg. Reused by all financier-
   * facing methods. Returns the resolved FinancierOrg for downstream use.
   */
  private async requireFinancierOrg(
    userId: string,
    opts: { allowSuspended?: boolean } = {},
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        tenantId: true,
        financierOrg: {
          select: {
            id: true,
            name: true,
            status: true,
            licenseNumber: true,
            logoUrl: true,
          },
        },
      },
    });
    if (!user?.financierOrg) {
      throw new ForbiddenException(
        'This account is not associated with a FinancierOrg',
      );
    }
    assertFinancierOrgUsable(user.financierOrg, opts);
    return { financierOrg: user.financierOrg, tenantId: user.tenantId };
  }

  // ═══════════════════════════════════════════════════════════════════════
  // FINANCIER-FACING — /financier/warehouses/*
  // ═══════════════════════════════════════════════════════════════════════

  private linkNotPendingConflict() {
    return new ConflictException({
      code: 'LINK_NOT_PENDING',
      message:
        'This onboarding request was already decided while your request was in flight.',
    });
  }

  /**
   * Warehouses this financier could still onboard — every active warehouse
   * of every active tenant (SCOPE-02: a bank is platform-level) MINUS
   * warehouses where a PENDING or ACTIVE link already exists for this org.
   * OFFBOARDED links don't count (financier can re-onboard a warehouse they
   * previously offboarded).
   *
   * Response shape matches FE AvailableWarehouse[].
   */
  async listAvailableWarehouses(callerUserId: string) {
    const { financierOrg } = await this.requireFinancierOrg(callerUserId, {
      allowSuspended: true,
    });

    // Warehouses already engaged (PENDING or ACTIVE with this financier).
    const engagedLinks = await this.prisma.warehouseLink.findMany({
      where: {
        financierOrgId: financierOrg.id,
        status: { in: ['PENDING', 'ACTIVE'] },
      },
      select: { warehouseId: true },
    });
    const engagedIds = new Set(engagedLinks.map((l) => l.warehouseId));

    const warehouses = await this.prisma.warehouse.findMany({
      where: {
        status: 'ACTIVE',
        tenant: { status: 'ACTIVE' },
        ...(engagedIds.size > 0
          ? { id: { notIn: [...engagedIds] } }
          : {}),
      },
      select: {
        id: true,
        name: true,
        location: true,
        tenant: { select: { id: true, name: true } },
      },
      orderBy: [{ tenant: { name: 'asc' } }, { name: 'asc' }],
    });

    return warehouses.map((w) => ({
      id: w.id,
      name: w.name,
      location: w.location,
      tenantId: w.tenant.id,
      tenantName: w.tenant.name,
    }));
  }

  /**
   * The financier's own warehouse links (all statuses, filtered).
   * Powers the FE Warehouses screen table.
   *
   * Includes placeholder null/zero counts for `totalStockValue`,
   * `lienedValue`, `clientCount` — Phase 4 fills these in from the
   * receipt / lien tables. FE already handles null gracefully per its
   * type declaration (all three fields are optional).
   */
  async listFinancierWarehouses(
    callerUserId: string,
    query: { status?: string; page?: string; limit?: string },
  ) {
    const { financierOrg } = await this.requireFinancierOrg(callerUserId, {
      allowSuspended: true,
    });
    const page = Math.max(1, parseInt(query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10)));

    // The bank's links in every tenant (SCOPE-02).
    const where: any = {
      financierOrgId: financierOrg.id,
      ...(query.status ? { status: query.status } : {}),
    };

    const [links, total] = await Promise.all([
      this.prisma.warehouseLink.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: { warehouse: this.linkWarehouse },
      }),
      this.prisma.warehouseLink.count({ where }),
    ]);

    // Enrich each row with live position numbers so the FE table's
    // Clients / Total Stock Value / Liened-to-you columns populate
    // properly. Computed per-warehouse:
    //   • clientCount     — distinct clients holding in-warehouse receipts
    //   • totalStockValue — sum of (qty × currentPrice) for all in-warehouse
    //                       receipts, ANY financier (this is the warehouse
    //                       operator's total stock, not just what's liened
    //                       to us)
    //   • lienedValue     — sum of (remainingQty × currentPrice) for liens
    //                       held by THIS financier org against receipts in
    //                       that warehouse
    // All three are decimal strings (matches FE contract).
    const enriched = await Promise.all(
      links.map(async (l) => {
        // Stock figures only where the bank is approved (EXP-04): a pending,
        // rejected or offboarded link shows none.
        // A link's tenant is its warehouse's, which also prices the stock.
        const rollups =
          l.status === 'ACTIVE'
            ? await this.computeWarehouseRollups(
                l.tenantId,
                l.warehouse.id,
                financierOrg.id,
              )
            : undefined;
        return this.projectFinancierWarehouseLink(l, rollups);
      }),
    );

    return {
      items: enriched,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Live position numbers per (warehouse, financier). Broken out so the
   * detail endpoint can reuse the exact same math the list uses.
   *
   * `tenantId` scopes both the receipt query and the price lookup —
   * a financier is cross-tenant but each warehouse belongs to exactly
   * one tenant, so this is unambiguous.
   */
  private async computeWarehouseRollups(
    tenantId: string,
    warehouseId: string,
    financierOrgId: string,
  ): Promise<{
    clientCount: number;
    totalStockValue: string;
    lienedValue: string;
    currency: string;
  }> {
    const [distinctClients, stockByCommodity, liens] = await Promise.all([
      // Distinct clients with in-warehouse stock.
      this.prisma.receipt.groupBy({
        by: ['clientId'],
        where: {
          warehouseId,
          tenantId,
          status: {
            in: [
              'ACTIVE',
              'HELD_WITHDRAWAL',
              'HELD_LOAN',
              'HELD_TRADE',
              'HELD_PLEDGE_PENDING',
              'HELD_LIEN',
            ],
          },
        },
      }),
      // Stock value: group by commodity so we can price each pile.
      this.prisma.receipt.groupBy({
        by: ['commodityId'],
        where: {
          warehouseId,
          tenantId,
          status: {
            in: [
              'ACTIVE',
              'HELD_WITHDRAWAL',
              'HELD_LOAN',
              'HELD_TRADE',
              'HELD_PLEDGE_PENDING',
              'HELD_LIEN',
            ],
          },
        },
        _sum: { quantity: true },
      }),
      // Liens THIS financier holds against receipts in this warehouse.
      this.prisma.lien.findMany({
        where: {
          financierOrgId,
          receipt: { warehouseId, tenantId },
          status: { in: [LienStatus.ACTIVE, LienStatus.PARTIALLY_RELEASED] },
        },
        select: {
          remainingQuantity: true,
          receipt: { select: { commodityId: true } },
        },
      }),
    ]);

    // Batch price lookup for every commodity we'll price.
    const commodityIds = new Set<string>();
    for (const g of stockByCommodity) commodityIds.add(g.commodityId);
    for (const l of liens) commodityIds.add(l.receipt.commodityId);
    const priceByCommodity = new Map<string, Prisma.Decimal>();
    let currency = 'NGN';
    for (const cid of commodityIds) {
      const p = await this.commodityPrices.currentPrice(tenantId, cid);
      if (p) {
        priceByCommodity.set(cid, p.pricePerUnit);
        currency = p.currency;
      }
    }

    let totalStockValue = new Prisma.Decimal(0);
    for (const g of stockByCommodity) {
      const price = priceByCommodity.get(g.commodityId);
      if (!price) continue;
      totalStockValue = totalStockValue.add(
        price.mul(g._sum.quantity ?? 0),
      );
    }
    let lienedValue = new Prisma.Decimal(0);
    for (const lien of liens) {
      const price = priceByCommodity.get(lien.receipt.commodityId);
      if (!price) continue;
      lienedValue = lienedValue.add(price.mul(lien.remainingQuantity));
    }

    return {
      clientCount: distinctClients.length,
      totalStockValue: totalStockValue.toFixed(2),
      lienedValue: lienedValue.toFixed(2),
      currency,
    };
  }

  /**
   * Submit a warehouse onboarding request. Creates a PENDING link and
   * notifies all Tenant Admins (they need to approve).
   *
   * Guards:
   *   - Warehouse belongs to this tenant + is ACTIVE
   *   - No existing PENDING or ACTIVE link between this financier and this warehouse
   *   - agreementDocUrl provided (must have been uploaded via /storage/upload first)
   */
  async onboardWarehouse(
    callerUserId: string,
    warehouseId: string,
    agreementDocUrl: string,
  ) {
    // `tenantId` is the bank user's own tenant: it checks the agreement
    // upload. The link belongs to the warehouse's tenant (SCOPE-02).
    const { financierOrg, tenantId } = await this.requireFinancierOrg(callerUserId);

    // TAs open this link from the onboarding queue, so it must be a file we
    // issued (an AGREEMENT_DOC uploaded by this financier's organisation).
    const agreementKey = await this.storage.assertOwnedUpload(agreementDocUrl, {
      kinds: ['AGREEMENT_DOC'],
      tenantId,
    });
    // Every bank's users share one organisation, so the check above can't
    // tell banks apart. A link lets its bank read the agreement (SEC-07), so
    // another bank's agreement is refused.
    const agreementOfAnotherBank = await this.prisma.warehouseLink.findFirst({
      where: {
        agreementDocUrl: { endsWith: `/files/${agreementKey}` },
        financierOrgId: { not: financierOrg.id },
      },
      select: { id: true },
    });
    if (agreementOfAnotherBank) {
      throw new BadRequestException({
        code: 'FILE_NOT_ACCEPTED',
        message:
          'This agreement belongs to another organisation. Upload your own via POST /storage/upload?kind=AGREEMENT_DOC.',
      });
    }

    // Any active tenant's active warehouse (SCOPE-02).
    const warehouse = await this.prisma.warehouse.findFirst({
      where: {
        id: warehouseId,
        status: 'ACTIVE',
        tenant: { status: 'ACTIVE' },
      },
      select: { id: true, name: true, tenantId: true },
    });
    if (!warehouse) {
      throw new NotFoundException('Warehouse not found (or not active)');
    }

    // Duplicate-check. OFFBOARDED links don't block a fresh submission —
    // the financier is free to re-onboard a warehouse they previously exited.
    const clash = await this.prisma.warehouseLink.findFirst({
      where: {
        financierOrgId: financierOrg.id,
        warehouseId,
        status: { in: ['PENDING', 'ACTIVE'] },
      },
      select: { id: true, status: true },
    });
    if (clash) {
      throw new ConflictException({
        code:
          clash.status === 'PENDING'
            ? 'WAREHOUSE_LINK_ALREADY_PENDING'
            : 'WAREHOUSE_LINK_ALREADY_ACTIVE',
        message:
          clash.status === 'PENDING'
            ? 'An onboarding request for this warehouse is already awaiting approval.'
            : 'This warehouse is already onboarded with your organisation.',
        existingLinkId: clash.id,
      });
    }

    // The warehouse's tenant approves it, and every lookup of the link
    // (client pledges, rollups) keys off this tenant.
    const link = await this.prisma.warehouseLink.create({
      data: {
        tenantId: warehouse.tenantId,
        financierOrgId: financierOrg.id,
        warehouseId,
        status: 'PENDING',
        agreementDocUrl: agreementDocUrl.trim(),
        createdById: callerUserId,
      },
      include: { warehouse: this.linkWarehouse },
    });

    // Fire notification to all TAs in the tenant. Best-effort — a
    // notifications outage must not fail the create.
    void this.notifications
      .notifyTenantAdmins(warehouse.tenantId, {
        type: 'WAREHOUSE_LINK_REQUESTED',
        title: `${financierOrg.name} wants to onboard ${warehouse.name}`,
        body: `Review the signed agreement and approve or reject in the Onboarding Requests queue.`,
        relatedEntityType: 'warehouse_link',
        relatedEntityId: link.id,
      })
      .catch(() => undefined);

    return this.projectFinancierWarehouseLink(link);
  }

  /**
   * Financier initiates offboarding of one of their ACTIVE links.
   * Blocked (409) when any ACTIVE lien exists in the warehouse for this
   * financier — matches spec §3.2 and the FE's "offboard disabled when
   * lienedValue > 0" rule.
   */
  async offboardWarehouse(callerUserId: string, linkId: string) {
    const { financierOrg } = await this.requireFinancierOrg(callerUserId);

    const link = await this.prisma.warehouseLink.findFirst({
      where: { id: linkId, financierOrgId: financierOrg.id },
    });
    if (!link) throw new NotFoundException('Warehouse link not found');
    // The warehouse's tenant (SCOPE-02).
    const tenantId = link.tenantId;
    if (link.status !== 'ACTIVE') {
      throw new BadRequestException(
        `Cannot offboard a link in status ${link.status}`,
      );
    }

    // One transaction: close the link, re-check liens, and reject the
    // bank's pending pledges at this warehouse (releasing their goods). An
    // acceptance racing this call requires an ACTIVE link in its own
    // transaction, so it either commits first (and the lien blocks the
    // offboard) or fails after it.
    const { updated, rejected } = await withSerializableTx(
      this.prisma,
      async (tx) => {
        const moved = await tx.warehouseLink.updateMany({
          where: {
            id: linkId,
            tenantId,
            financierOrgId: financierOrg.id,
            status: 'ACTIVE',
          },
          data: {
            status: 'OFFBOARDED',
            decidedById: callerUserId,
            decidedAt: new Date(),
          },
        });
        if (moved.count === 0) {
          throw new ConflictException({
            code: 'LINK_NOT_ACTIVE',
            message: 'This warehouse link is no longer active.',
          });
        }
        // Block if any active lien exists in this warehouse for this financier.
        const activeLiens = await tx.lien.count({
          where: {
            tenantId,
            financierOrgId: financierOrg.id,
            status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
            receipt: { warehouseId: link.warehouseId },
          },
        });
        if (activeLiens > 0) {
          throw new ConflictException({
            code: 'ACTIVE_LIENS_EXIST',
            message: `Cannot offboard: ${activeLiens} active lien(s) still exist in this warehouse. Release all liens first.`,
            activeLienCount: activeLiens,
          });
        }
        const rejected = await rejectPendingPledges(
          tx,
          this.ledger,
          { financierOrgId: financierOrg.id, warehouseId: link.warehouseId },
          `${financierOrg.name} is no longer onboarded at this warehouse.`,
          callerUserId,
        );
        const updated = await tx.warehouseLink.findUniqueOrThrow({
          where: { id: linkId },
          include: { warehouse: this.linkWarehouse },
        });
        return { updated, rejected };
      },
      // Rejecting many pending pledges is one transaction; allow for it.
      { timeoutMs: 60_000 },
    );

    for (const p of rejected) {
      void this.notifications
        .notifyUser(p.clientId, {
          tenantId: p.tenantId,
          type: 'PLEDGE_REJECTED',
          title: `Pledge rejected — ${financierOrg.name} left this warehouse`,
          body: `Your pending pledge of ${p.quantity.toString()} ${p.unit} was rejected because ${financierOrg.name} is no longer onboarded at ${updated.warehouse.name}. The volume is available again.`,
          relatedEntityType: 'pledge',
          relatedEntityId: p.id,
        })
        .catch(() => undefined);
    }

    return this.projectFinancierWarehouseLink(updated);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // TA-FACING — /admin/warehouse-links/*
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * `tenantId` null is the global admin's read of every tenant (SCOPE-01,
   * decision D-7); deciding a request stays with the warehouse's tenant.
   */
  async listAdminWarehouseLinks(
    tenantId: string | null,
    query: {
      status?: string;
      page?: string;
      limit?: string;
      financierOrgId?: string;
      search?: string;
    },
  ) {
    const { page, limit, skip } = pageParams(query.page, query.limit);

    const where: any = {
      ...(tenantId ? { tenantId } : {}),
      ...(query.status ? { status: query.status } : {}),
      // One bank's links, for its "linked warehouses" view (R-17).
      ...(query.financierOrgId ? { financierOrgId: query.financierOrgId } : {}),
      // Every word matches the bank, the warehouse or its code.
      AND: searchWords(query.search).map((w) => ({
        OR: [
          { financierOrg: { name: contains(w) } },
          { warehouse: { name: contains(w) } },
          { warehouse: { code: contains(w) } },
        ],
      })),
    };

    const [links, total] = await Promise.all([
      this.prisma.warehouseLink.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          financierOrg: {
            select: {
              id: true,
              name: true,
              logoUrl: true,
              licenseNumber: true,
            },
          },
          warehouse: this.linkWarehouse,
        },
      }),
      this.prisma.warehouseLink.count({ where }),
    ]);

    return {
      items: links.map((l) => this.projectAdminWarehouseLink(l)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async approveWarehouseLink(
    tenantId: string,
    adminUserId: string,
    linkId: string,
  ) {
    const link = await this.prisma.warehouseLink.findFirst({
      where: { id: linkId, tenantId },
      include: {
        financierOrg: { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true } },
      },
    });
    if (!link) throw new NotFoundException('Onboarding request not found');
    if (link.status !== 'PENDING') {
      throw new BadRequestException(
        `Cannot approve a link in status ${link.status}`,
      );
    }

    // The approval and its activity row commit together (AUD-01): a
    // commercial milestone, a new financier↔warehouse relationship going
    // live, in the warehouse's tenant.
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.warehouseLink.updateMany({
        where: { id: linkId, tenantId, status: 'PENDING' },
        data: {
          status: 'ACTIVE',
          signedAt: new Date(),
          decidedById: adminUserId,
          decidedAt: new Date(),
        },
      });
      if (moved.count === 0) throw this.linkNotPendingConflict();
      await tx.activityLog.create({
        data: {
          tenantId,
          userId: adminUserId,
          action: 'warehouse_link.approved',
          entityType: 'WAREHOUSE_LINK',
          entityId: link.id,
          description: `${link.financierOrg.name} was approved to onboard ${link.warehouse.name}`,
          metadata: {
            severity: 'INFO',
            financierOrgId: link.financierOrg.id,
            warehouseId: link.warehouse.id,
          },
        },
      });
    });
    const updated = await this.prisma.warehouseLink.findUniqueOrThrow({
      where: { id: linkId },
      include: {
        financierOrg: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            licenseNumber: true,
          },
        },
        warehouse: this.linkWarehouse,
      },
    });

    // Notify all financier-org users so their Warehouses screen refreshes
    // and they can start accepting pledges from that warehouse's clients.
    const financierUserIds = await this.prisma.user
      .findMany({
        where: { financierOrgId: link.financierOrg.id, status: 'ACTIVE' },
        select: { id: true },
      })
      .then((rows) => rows.map((r) => r.id));

    void Promise.all(
      financierUserIds.map((userId) =>
        this.notifications
          .notifyUser(userId, {
            tenantId,
            type: 'WAREHOUSE_LINK_APPROVED',
            title: `${link.warehouse.name} approved`,
            body: `Your onboarding request for ${link.warehouse.name} is now active. Clients can begin pledging receipts to you.`,
            relatedEntityType: 'warehouse_link',
            relatedEntityId: link.id,
          })
          .catch(() => undefined),
      ),
    );

    return this.projectAdminWarehouseLink(updated);
  }

  async rejectWarehouseLink(
    tenantId: string,
    adminUserId: string,
    linkId: string,
    reason: string,
  ) {
    const link = await this.prisma.warehouseLink.findFirst({
      where: { id: linkId, tenantId },
      include: {
        financierOrg: { select: { id: true, name: true } },
        warehouse: { select: { id: true, name: true } },
      },
    });
    if (!link) throw new NotFoundException('Onboarding request not found');
    if (link.status !== 'PENDING') {
      throw new BadRequestException(
        `Cannot reject a link in status ${link.status}`,
      );
    }

    // Rejection folds into OFFBOARDED per the FE's 3-status enum. The
    // decisionReason distinguishes "rejected by TA" from "financier
    // offboarded themselves" (which has no reason). If the FE ever wants
    // to render these differently, they can branch on
    // `decisionReason !== null && signedAt === null`.
    // Severity WARNING on the GA feed: a rejection is a commercial signal.
    // Written with the rejection (AUD-01).
    await this.prisma.$transaction(async (tx) => {
      const moved = await tx.warehouseLink.updateMany({
        where: { id: linkId, tenantId, status: 'PENDING' },
        data: {
          status: 'OFFBOARDED',
          decidedById: adminUserId,
          decidedAt: new Date(),
          decisionReason: reason,
        },
      });
      if (moved.count === 0) throw this.linkNotPendingConflict();
      await tx.activityLog.create({
        data: {
          tenantId,
          userId: adminUserId,
          action: 'warehouse_link.rejected',
          entityType: 'WAREHOUSE_LINK',
          entityId: link.id,
          description: `${link.financierOrg.name}'s onboarding request for ${link.warehouse.name} was rejected: ${reason}`,
          metadata: {
            severity: 'WARNING',
            reason,
            financierOrgId: link.financierOrg.id,
            warehouseId: link.warehouse.id,
          },
        },
      });
    });
    const updated = await this.prisma.warehouseLink.findUniqueOrThrow({
      where: { id: linkId },
      include: {
        financierOrg: {
          select: {
            id: true,
            name: true,
            logoUrl: true,
            licenseNumber: true,
          },
        },
        warehouse: this.linkWarehouse,
      },
    });

    const financierUserIds = await this.prisma.user
      .findMany({
        where: { financierOrgId: link.financierOrg.id, status: 'ACTIVE' },
        select: { id: true },
      })
      .then((rows) => rows.map((r) => r.id));

    void Promise.all(
      financierUserIds.map((userId) =>
        this.notifications
          .notifyUser(userId, {
            tenantId,
            type: 'WAREHOUSE_LINK_REJECTED',
            title: `${link.warehouse.name} onboarding rejected`,
            body: `Reason: ${reason}`,
            relatedEntityType: 'warehouse_link',
            relatedEntityId: link.id,
          })
          .catch(() => undefined),
      ),
    );

    return this.projectAdminWarehouseLink(updated);
  }

  // ═══════════════════════════════════════════════════════════════════════
  // PROJECTIONS
  // ═══════════════════════════════════════════════════════════════════════
  //
  // Both projections match FE types in src/api/types/collateral.ts.
  // Phase 3 leaves totalStockValue / lienedValue / clientCount as null;
  // Phase 4 populates them from the receipts + liens tables.

  /** The warehouse fields a bank's link rows carry, with its tenant. */
  private readonly linkWarehouse = {
    select: {
      id: true,
      name: true,
      location: true,
      tenant: { select: { id: true, name: true } },
    },
  } as const;

  private projectFinancierWarehouseLink(
    l: {
      id: string;
      warehouse: {
        id: string;
        name: string;
        location: string;
        tenant: { id: string; name: string };
      };
      status: WarehouseLinkStatus;
      agreementDocUrl: string | null;
      signedAt: Date | null;
      decisionReason: string | null;
    },
    rollups?: {
      clientCount: number;
      totalStockValue: string;
      lienedValue: string;
      currency: string;
    },
  ) {
    return {
      id: l.id,
      warehouse: {
        id: l.warehouse.id,
        name: l.warehouse.name,
        location: l.warehouse.location,
        tenantId: l.warehouse.tenant.id,
        tenantName: l.warehouse.tenant.name,
      },
      status: l.status,
      agreementDocUrl: l.agreementDocUrl,
      signedAt: l.signedAt,
      // TA rejection reasons surface here too, so a financier looking at
      // an OFFBOARDED link they didn't cause can see why.
      decisionReason: l.decisionReason,
      // Live rollups from computeWarehouseRollups; null when not supplied
      // (e.g. on the onboard/offboard mutations where they'd be 0/0/0
      // anyway and the FE is about to refetch the list).
      totalStockValue: rollups?.totalStockValue ?? null,
      lienedValue: rollups?.lienedValue ?? null,
      clientCount: rollups?.clientCount ?? null,
      currency: rollups?.currency ?? null,
    };
  }

  private projectAdminWarehouseLink(l: {
    id: string;
    financierOrg: {
      id: string;
      name: string;
      logoUrl: string | null;
      licenseNumber: string | null;
    };
    warehouse: {
      id: string;
      name: string;
      location: string;
      tenant: { id: string; name: string };
    };
    status: WarehouseLinkStatus;
    agreementDocUrl: string | null;
    decisionReason: string | null;
    createdAt: Date;
  }) {
    return {
      id: l.id,
      financier: {
        id: l.financierOrg.id,
        name: l.financierOrg.name,
        logoUrl: l.financierOrg.logoUrl,
        licenseNumber: l.financierOrg.licenseNumber,
      },
      warehouse: {
        id: l.warehouse.id,
        name: l.warehouse.name,
        location: l.warehouse.location,
        tenantId: l.warehouse.tenant.id,
        tenantName: l.warehouse.tenant.name,
      },
      status: l.status,
      agreementDocUrl: l.agreementDocUrl,
      decisionReason: l.decisionReason,
      createdAt: l.createdAt,
    };
  }
}
