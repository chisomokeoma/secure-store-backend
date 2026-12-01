import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import {
  PaymentDestinationDto,
  UpdatePaymentSettingsDto,
} from './dto/payment-settings.dto';

/** Where a client pays for a withdrawal (FEAT-02). */
export interface PaymentDestination {
  bankName: string;
  accountNumber: string;
  accountName: string;
  instructions: string | null;
}

interface AccountColumns {
  paymentBankName: string | null;
  paymentAccountNumber: string | null;
  paymentAccountName: string | null;
  paymentInstructions: string | null;
}

const ACCOUNT_SELECT = {
  paymentBankName: true,
  paymentAccountNumber: true,
  paymentAccountName: true,
  paymentInstructions: true,
} as const;

/** The account on a tenant or warehouse row; null unless it's complete. */
function destinationOf(row: AccountColumns | null): PaymentDestination | null {
  if (
    !row?.paymentBankName ||
    !row.paymentAccountNumber ||
    !row.paymentAccountName
  ) {
    return null;
  }
  return {
    bankName: row.paymentBankName,
    accountNumber: row.paymentAccountNumber,
    accountName: row.paymentAccountName,
    instructions: row.paymentInstructions,
  };
}

function columnsOf(d: PaymentDestinationDto | null): AccountColumns {
  return {
    paymentBankName: d?.bankName.trim() ?? null,
    paymentAccountNumber: d?.accountNumber ?? null,
    paymentAccountName: d?.accountName.trim() ?? null,
    paymentInstructions: d?.instructions?.trim() || null,
  };
}

/**
 * Withdrawal payment settings (FEAT-02, DATA-01): the handling fee each
 * withdrawal adds, and the account clients pay into. The tenant's account
 * applies to every warehouse that doesn't name its own. Tenant admins set
 * them; every change is audited with the write and told to the tenant's
 * admins, since a changed account number is where fees would go astray.
 */
@Injectable()
export class PaymentSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Where a client pays for a withdrawal from this warehouse, if set. */
  async destinationFor(
    tenantId: string,
    warehouseId: string,
  ): Promise<PaymentDestination | null> {
    const [warehouse, tenant] = await Promise.all([
      this.prisma.warehouse.findFirst({
        where: { id: warehouseId, tenantId },
        select: ACCOUNT_SELECT,
      }),
      this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: ACCOUNT_SELECT,
      }),
    ]);
    return destinationOf(warehouse) ?? destinationOf(tenant);
  }

  /** The handling fee a new withdrawal adds (DATA-01). */
  async handlingFee(tenantId: string): Promise<Prisma.Decimal> {
    const tenant = await this.prisma.tenant.findUniqueOrThrow({
      where: { id: tenantId },
      select: { withdrawalHandlingFee: true },
    });
    return tenant.withdrawalHandlingFee;
  }

  /** GET /admin/payment-settings. */
  async getSettings(tenantId: string) {
    const [tenant, warehouses] = await Promise.all([
      this.prisma.tenant.findUniqueOrThrow({
        where: { id: tenantId },
        select: { withdrawalHandlingFee: true, ...ACCOUNT_SELECT },
      }),
      this.prisma.warehouse.findMany({
        where: { tenantId },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, code: true, ...ACCOUNT_SELECT },
      }),
    ]);
    const tenantDestination = destinationOf(tenant);
    return {
      handlingFee: tenant.withdrawalHandlingFee.toFixed(2),
      currency: 'NGN',
      destination: tenantDestination,
      warehouses: warehouses.map((w) => ({
        id: w.id,
        name: w.name,
        code: w.code,
        // The warehouse's own account; `effective` is what clients see.
        destination: destinationOf(w),
        effective: destinationOf(w) ?? tenantDestination,
      })),
    };
  }

  /** PUT /admin/payment-settings. */
  async updateSettings(
    tenantId: string,
    userId: string,
    dto: UpdatePaymentSettingsDto,
  ) {
    const data: Prisma.TenantUpdateInput = {};
    if (dto.handlingFee !== undefined) {
      data.withdrawalHandlingFee = new Prisma.Decimal(dto.handlingFee);
    }
    if (dto.destination !== undefined) {
      Object.assign(data, columnsOf(dto.destination));
    }
    if (Object.keys(data).length) {
      await this.prisma.$transaction(async (tx) => {
        const before = await tx.tenant.findUniqueOrThrow({
          where: { id: tenantId },
          select: { withdrawalHandlingFee: true, ...ACCOUNT_SELECT },
        });
        await tx.tenant.update({ where: { id: tenantId }, data });
        await tx.activityLog.create({
          data: {
            tenantId,
            userId,
            action: 'payment_settings.updated',
            entityType: 'TENANT',
            entityId: tenantId,
            description: 'Withdrawal payment settings were changed',
            metadata: {
              ...(dto.handlingFee !== undefined
                ? {
                    handlingFee: {
                      from: before.withdrawalHandlingFee.toFixed(2),
                      to: new Prisma.Decimal(dto.handlingFee).toFixed(2),
                    },
                  }
                : {}),
              ...(dto.destination !== undefined
                ? {
                    destination: {
                      from: destinationOf(before),
                      to: destinationOf(columnsOf(dto.destination)),
                    },
                  }
                : {}),
            } as Prisma.InputJsonValue,
          },
        });
      });
      if (dto.destination !== undefined) {
        void this.notifications
          .notifyTenantAdmins(tenantId, {
            type: 'PAYMENT_ACCOUNT_CHANGED',
            title: 'Withdrawal payment account changed',
            body: dto.destination
              ? `Clients now pay withdrawal fees into ${dto.destination.bankName} ${dto.destination.accountNumber} (${dto.destination.accountName}).`
              : 'The organisation no longer shows a payment account to clients.',
            relatedEntityType: 'tenant',
            relatedEntityId: tenantId,
          })
          .catch(() => undefined);
      }
    }
    return this.getSettings(tenantId);
  }

  /**
   * PUT (a destination) or DELETE (null) /admin/payment-settings/warehouses/
   * :warehouseId: this warehouse's own account, or back to the tenant's.
   */
  async setWarehouseDestination(
    tenantId: string,
    userId: string,
    warehouseId: string,
    dto: PaymentDestinationDto | null,
  ) {
    await this.prisma.$transaction(async (tx) => {
      const before = await tx.warehouse.findFirst({
        where: { id: warehouseId, tenantId },
        select: { id: true, name: true, ...ACCOUNT_SELECT },
      });
      if (!before) throw new NotFoundException('Warehouse not found');
      await tx.warehouse.update({
        where: { id: warehouseId },
        data: columnsOf(dto),
      });
      await tx.activityLog.create({
        data: {
          tenantId,
          userId,
          action: dto
            ? 'warehouse.payment_account_set'
            : 'warehouse.payment_account_removed',
          entityType: 'WAREHOUSE',
          entityId: warehouseId,
          description: dto
            ? `${before.name} now takes withdrawal payments into its own account`
            : `${before.name} now uses the organisation's payment account`,
          metadata: {
            from: destinationOf(before),
            to: destinationOf(columnsOf(dto)),
          } as unknown as Prisma.InputJsonValue,
        },
      });
      void this.notifications
        .notifyTenantAdmins(tenantId, {
          type: 'PAYMENT_ACCOUNT_CHANGED',
          title: `Payment account changed for ${before.name}`,
          body: dto
            ? `Clients of ${before.name} now pay withdrawal fees into ${dto.bankName} ${dto.accountNumber} (${dto.accountName}).`
            : `Clients of ${before.name} now pay into the organisation's account.`,
          relatedEntityType: 'warehouse',
          relatedEntityId: warehouseId,
        })
        .catch(() => undefined);
    });
    return this.getSettings(tenantId);
  }
}
