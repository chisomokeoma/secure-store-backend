import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import { withSerializableTx } from '../inventory/inventory.tx';
import { NotificationsService } from '../notifications/notifications.service';
import { ForceReleaseDto } from './dto/force-release.dto';
import { ListAdminLiensDto } from './dto/list-liens.dto';

/**
 * Global-Admin force-release. Terminal, immutable, court-order-only. This
 * is the exceptional override path — a Global Admin lifts a lien outside
 * the normal financier-approved release flow, always with a supporting
 * document, always audited.
 *
 * Exactly one ForceRelease row can exist per lien (@unique on lienId).
 * Trying twice returns the same row (idempotent from the caller's POV).
 *
 * Volume mechanics:
 *   - Full release of whatever remains (equivalent to a "release everything
 *     that's still liened" action).
 *   - ledger.release() flips the current HELD_LIEN leaf to ACTIVE.
 *   - lien.status → FORCE_RELEASED. Distinct terminal state from RELEASED
 *     so financier can filter their portfolio to see admin-overridden liens
 *     separately.
 *
 * Notifications go to BOTH parties (financier org users AND the client),
 * per spec §6.
 *
 * Global admins work across tenants (SCOPE-01): a lien is found by id in
 * any tenant, and the ledger, audit rows and notifications use the lien's
 * own tenant. Only the court order is checked against the admin's tenant,
 * which is where the admin uploaded it.
 */
@Injectable()
export class AdminLiensService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ledger: InventoryLedgerService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
  ) {}

  async forceReleaseLien(
    adminTenantId: string,
    adminUserId: string,
    lienId: string,
    dto: ForceReleaseDto,
  ) {
    const lien = await this.prisma.lien.findUnique({
      where: { id: lienId },
      include: {
        financierOrg: { select: { id: true, name: true } },
        client: {
          select: { id: true, firstName: true, lastName: true },
        },
        receipt: { select: { id: true, receiptNumber: true } },
        forceRelease: true,
      },
    });
    if (!lien) throw new NotFoundException('Lien not found');
    const tenantId = lien.tenantId;
    // The court order is the legal basis for this override and the audit
    // row points at it, so it must be a COURT_ORDER file the caller's
    // organisation uploaded — not an arbitrary string.
    await this.storage.assertOwnedUpload(dto.courtOrderDocUrl, {
      kinds: ['COURT_ORDER'],
      tenantId: adminTenantId,
    });
    if (lien.forceRelease) {
      // Idempotent: already force-released → return the existing state
      // instead of erroring. FE can safely re-post if the button gets
      // double-clicked.
      return this.projectForceReleased(lien.id);
    }
    if (lien.status === 'RELEASED') {
      throw new BadRequestException({
        code: 'LIEN_ALREADY_RELEASED',
        message:
          'This lien has already been fully released through the normal flow; no force-release needed.',
      });
    }

    // One transaction: claim the lien (only if still live), release whatever
    // its leaf still holds, and write the audit row. A concurrent approval
    // or a double submit waits, then finds the lien already closed.
    const released = await withSerializableTx(this.prisma, async (tx) => {
      const moved = await tx.lien.updateMany({
        where: {
          id: lien.id,
          tenantId,
          status: { in: ['ACTIVE', 'PARTIALLY_RELEASED'] },
        },
        data: {
          status: 'FORCE_RELEASED',
          remainingQuantity: new Prisma.Decimal(0),
          releasedAt: new Date(),
        },
      });
      if (moved.count === 0) return false;
      // Re-read inside the transaction: a partial release may have moved
      // the lien onto a smaller leaf since the first read.
      const current = await tx.lien.findUniqueOrThrow({
        where: { id: lien.id },
      });
      // Uses the same ledger.release primitive as the normal path — the
      // difference is only the audit trail.
      await this.ledger.release(
        {
          tenantId,
          heldReceiptId: current.receiptId,
          expectedStatus: 'HELD_LIEN',
          expectedTxnId: current.pledgeId,
          reason: `Force-released by admin: ${dto.reason}`,
          actorUserId: adminUserId,
          idempotencyKey: `lien:force-release:${lien.id}`,
        },
        { tx },
      );
      await tx.forceRelease.create({
        data: {
          tenantId,
          lienId: lien.id,
          adminId: adminUserId,
          reason: dto.reason,
          courtOrderDocUrl: dto.courtOrderDocUrl,
        },
      });
      // Platform-wide activity, CRITICAL: a court-order override of a
      // bank's collateral. Written with the change (AUD-01); the reason and
      // court order also stay on the ForceRelease row.
      await tx.activityLog.create({
        data: {
          tenantId,
          userId: adminUserId,
          action: 'lien.force_released',
          entityType: 'LIEN',
          entityId: lien.id,
          description: `Lien on receipt ${lien.receipt.receiptNumber} (${lien.financierOrg.name}) was force-released`,
          metadata: {
            severity: 'CRITICAL',
            reason: dto.reason,
            courtOrderDocUrl: dto.courtOrderDocUrl,
          },
        },
      });
      return true;
    });
    if (!released) {
      // Someone else closed the lien first: a double submit gets the
      // existing result, anything else a clear conflict.
      const existing = await this.prisma.forceRelease.findUnique({
        where: { lienId: lien.id },
      });
      if (existing) return this.projectForceReleased(lien.id);
      throw new BadRequestException({
        code: 'LIEN_ALREADY_RELEASED',
        message:
          'This lien has already been fully released through the normal flow; no force-release needed.',
      });
    }

    // Notify both parties.
    void this.notifyBoth(tenantId, lien, dto).catch(() => undefined);

    return this.projectForceReleased(lien.id);
  }

  // ─── Read side: every tenant (SCOPE-03) ────────────────────────────────

  /** GET /admin/liens: search and filter liens across tenants. */
  async listLiens(q: ListAdminLiensDto) {
    const page = q.page ?? 1;
    const limit = q.limit ?? 20;
    const text = (value: string) => ({
      contains: value,
      mode: 'insensitive' as const,
    });
    const words = (q.search ?? '').trim().split(/\s+/).filter(Boolean);
    const where: Prisma.LienWhereInput = {
      ...(q.status ? { status: q.status } : {}),
      ...(q.financierOrgId ? { financierOrgId: q.financierOrgId } : {}),
      ...(q.tenantId ? { tenantId: q.tenantId } : {}),
      AND: words.slice(0, 5).map((w) => ({
        OR: [
          { id: w },
          { receipt: { receiptNumber: text(w) } },
          { pledge: { receipt: { receiptNumber: text(w) } } },
          { client: { firstName: text(w) } },
          { client: { lastName: text(w) } },
          { financierOrg: { name: text(w) } },
        ],
      })),
    };
    const [rows, total] = await Promise.all([
      this.prisma.lien.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
        include: {
          tenant: { select: { id: true, name: true } },
          financierOrg: { select: { id: true, name: true } },
          client: { select: { id: true, firstName: true, lastName: true } },
          receipt: {
            select: {
              receiptNumber: true,
              warehouse: { select: { id: true, name: true } },
              commodity: { select: { name: true, unitOfMeasure: true } },
            },
          },
        },
      }),
      this.prisma.lien.count({ where }),
    ]);
    return {
      items: rows.map((l) => ({
        id: l.id,
        status: l.status,
        quantity: l.quantity.toString(),
        remainingQuantity: l.remainingQuantity.toString(),
        unit: l.receipt.commodity.unitOfMeasure,
        receiptNumber: l.receipt.receiptNumber,
        commodity: l.receipt.commodity.name,
        warehouse: l.receipt.warehouse,
        client: {
          id: l.client.id,
          name: `${l.client.firstName} ${l.client.lastName}`,
        },
        financierOrg: l.financierOrg,
        tenant: l.tenant,
        placedAt: l.placedAt,
        releasedAt: l.releasedAt,
        createdAt: l.createdAt,
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /** GET /admin/liens/:id: one lien in any tenant, with its force-release. */
  getLien(lienId: string) {
    return this.projectForceReleased(lienId);
  }

  async getForceReleaseDetail(lienId: string) {
    return this.projectForceReleased(lienId);
  }

  // ─── Helpers ───────────────────────────────────────────────────────────

  private async notifyBoth(
    tenantId: string,
    lien: {
      id: string;
      clientId: string;
      financierOrgId: string;
      financierOrg: { name: string };
      receipt: { receiptNumber: string };
    },
    dto: ForceReleaseDto,
  ) {
    // Financier org users
    const financierUsers = await this.prisma.user.findMany({
      where: { financierOrgId: lien.financierOrgId, status: 'ACTIVE' },
      select: { id: true },
    });
    const financierNotifications = financierUsers.map((u) =>
      this.notifications
        .notifyUser(u.id, {
          tenantId,
          type: 'LIEN_FORCE_RELEASED',
          title: 'Lien force-released by admin',
          body: `A Global Admin has force-released the lien on receipt ${lien.receipt.receiptNumber}. Reason: ${dto.reason}`,
          relatedEntityType: 'lien',
          relatedEntityId: lien.id,
        })
        .catch(() => undefined),
    );

    // Client — same event, different tone
    const clientNotification = this.notifications
      .notifyUser(lien.clientId, {
        tenantId,
        type: 'LIEN_FORCE_RELEASED',
        title: 'Lien force-released',
        body: `The lien held by ${lien.financierOrg.name} on receipt ${lien.receipt.receiptNumber} has been force-released by an admin. Volume is available again.`,
        relatedEntityType: 'lien',
        relatedEntityId: lien.id,
      })
      .catch(() => undefined);

    await Promise.all([...financierNotifications, clientNotification]);
  }

  private async projectForceReleased(lienId: string) {
    const lien = await this.prisma.lien.findUnique({
      where: { id: lienId },
      include: {
        tenant: { select: { id: true, name: true } },
        forceRelease: {
          include: {
            admin: {
              select: {
                id: true,
                firstName: true,
                lastName: true,
                email: true,
              },
            },
          },
        },
        financierOrg: {
          select: { id: true, name: true, logoUrl: true },
        },
        client: { select: { id: true, firstName: true, lastName: true } },
        receipt: {
          select: {
            id: true,
            receiptNumber: true,
            warehouse: { select: { id: true, name: true } },
            commodity: { select: { name: true, unitOfMeasure: true } },
          },
        },
      },
    });
    if (!lien) throw new NotFoundException('Lien not found');
    return {
      id: lien.id,
      tenant: lien.tenant,
      status: lien.status,
      quantity: lien.quantity.toString(),
      remainingQuantity: lien.remainingQuantity.toString(),
      placedAt: lien.placedAt,
      releasedAt: lien.releasedAt,
      financier: {
        id: lien.financierOrg.id,
        name: lien.financierOrg.name,
        logoUrl: lien.financierOrg.logoUrl,
      },
      client: {
        id: lien.client.id,
        name: `${lien.client.firstName} ${lien.client.lastName}`,
      },
      receipt: {
        id: lien.receipt.id,
        receiptNumber: lien.receipt.receiptNumber,
        commodity: lien.receipt.commodity.name,
        unit: lien.receipt.commodity.unitOfMeasure,
      },
      warehouse: lien.receipt.warehouse,
      forceRelease: lien.forceRelease
        ? {
            id: lien.forceRelease.id,
            reason: lien.forceRelease.reason,
            courtOrderDocUrl: lien.forceRelease.courtOrderDocUrl,
            createdAt: lien.forceRelease.createdAt,
            admin: {
              id: lien.forceRelease.admin.id,
              name: `${lien.forceRelease.admin.firstName} ${lien.forceRelease.admin.lastName}`,
              email: lien.forceRelease.admin.email,
            },
          }
        : null,
    };
  }
}
