import {
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { NotificationType, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { FRONTEND_ROUTES, frontendUrl } from '../common/frontend-url';

/**
 * The shape every dispatch call hands in. Title/body are pre-rendered by the
 * call site (closest to the domain logic — knows the verb, the actor, the
 * amount). The data blob is optional and only used by call sites that need to
 * surface something extra in the bell (e.g. counterparty name, dispatch ETA)
 * without dragging a schema migration.
 */
export interface DispatchInput {
  tenantId: string;
  userId: string;
  type: NotificationType;
  title: string;
  body?: string;
  relatedEntityType?: string;
  relatedEntityId?: string;
  data?: Prisma.InputJsonValue;
  /** Extra addresses for the email copy (the old one, when an address changes). */
  emailAlsoTo?: string[];
}

type Tx = Prisma.TransactionClient;

/**
 * Notification types that also go by email (S-5, B-15). Security notices
 * tell the owner about a change to their account or to where money goes:
 * they're always emailed. Events are emailed unless the person turned email
 * notifications off.
 */
const SECURITY_EMAILS = new Set<NotificationType>([
  'PASSWORD_CHANGED',
  'TRANSACTION_PIN_CHANGED',
  'TRANSACTION_PIN_LOCKED',
  'TWO_FACTOR_CHANGED',
  'CONTACT_EMAIL_CHANGED',
  'CLIENT_ATTACHED',
  'BANK_DETAILS_CHANGED',
  'PAYMENT_ACCOUNT_CHANGED',
]);
const EVENT_EMAILS = new Set<NotificationType>([
  'PLEDGE_CREATED',
  'PLEDGE_ACCEPTED',
  'PLEDGE_REJECTED',
  'DEPOSIT_APPROVED',
  'DEPOSIT_REJECTED',
  'WITHDRAWAL_APPROVED',
  'WITHDRAWAL_DISPATCHED',
  'RELEASE_APPROVED',
  'WAREHOUSE_LINK_REQUESTED',
]);
const SECURITY_ADVICE =
  "If this was you, there's nothing to do. If it wasn't, reset your password straight away and tell your administrator.";

@Injectable()
export class NotificationsService {
  private readonly log = new Logger(NotificationsService.name);
  constructor(
    private prisma: PrismaService,
    private email: EmailService,
  ) {}

  /**
   * The transaction the caller is in, or the root client. Notification rows
   * have no globally omitted fields, so the root client can stand in for a
   * transaction client here.
   */
  private client(tx?: Tx): Tx {
    return tx ?? (this.prisma as unknown as Tx);
  }

  /**
   * Every read path is per-user. An undefined id would make Prisma drop the
   * filter and return every user's notifications, so refuse outright.
   */
  private requireUserId(userId: string | undefined): string {
    if (!userId) throw new UnauthorizedException();
    return userId;
  }

  // ── Read path ─────────────────────────────────────────────────────────────

  /**
   * Paginated notification list for the bell + a fresh unreadCount on every
   * read so the badge stays accurate even without a websocket. `unreadOnly`
   * gates the list — useful for the dropdown which only shows unread.
   */
  async getNotifications(
    userId: string,
    opts: {
      page?: string | number;
      limit?: string | number;
      unreadOnly?: string | boolean;
    } = {},
  ) {
    this.requireUserId(userId);
    const page = Math.max(1, Number(opts.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(opts.limit ?? 20)));
    const skip = (page - 1) * limit;
    const unreadOnly =
      opts.unreadOnly === true || opts.unreadOnly === 'true';

    const where: Prisma.NotificationWhereInput = {
      userId,
      ...(unreadOnly ? { isRead: false } : {}),
    };

    const [rows, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({ where: { userId, isRead: false } }),
    ]);

    return {
      data: rows.map((n) => ({
        id: n.id,
        type: n.type,
        title: n.title,
        body: n.body,
        relatedEntityType: n.relatedEntityType,
        relatedEntityId: n.relatedEntityId,
        data: n.data,
        isRead: n.isRead,
        readAt: n.readAt,
        createdAt: n.createdAt,
      })),
      meta: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit) || 1,
        unreadCount,
      },
    };
  }

  async markAllRead(userId: string) {
    this.requireUserId(userId);
    const result = await this.prisma.notification.updateMany({
      where: { userId, isRead: false },
      data: { isRead: true, readAt: new Date() },
    });
    return { success: true, updated: result.count };
  }

  async markRead(userId: string, notificationId: string) {
    this.requireUserId(userId);
    // Scope by userId so a forged id from another user errors as not-found.
    const n = await this.prisma.notification.findFirst({
      where: { id: notificationId, userId },
      select: { id: true, isRead: true },
    });
    if (!n) throw new NotFoundException('Notification not found');
    if (!n.isRead) {
      await this.prisma.notification.update({
        where: { id: n.id },
        data: { isRead: true, readAt: new Date() },
      });
    }
    return { success: true };
  }

  // ── Dispatch (write path) ─────────────────────────────────────────────────

  /**
   * Single-recipient dispatch. Wrapped in try/catch — a notification failure
   * must NEVER take down the domain action that triggered it (an admin's
   * approval still succeeds even if the bell write hiccups).
   *
   * Pass a `tx` when calling from inside an existing $transaction so the
   * notification commits/rolls back with the domain change. Otherwise the
   * default Prisma client is used.
   */
  async dispatch(input: DispatchInput, tx?: Tx): Promise<void> {
    const client = this.client(tx);
    try {
      await client.notification.create({
        data: {
          tenantId: input.tenantId,
          userId: input.userId,
          type: input.type,
          title: input.title,
          body: input.body,
          relatedEntityType: input.relatedEntityType,
          relatedEntityId: input.relatedEntityId,
          data: input.data,
        },
      });
      if (!tx) void this.emailCopies([input.userId], input);
    } catch (err: any) {
      this.log.warn(
        `Notification dispatch failed for user=${input.userId} type=${input.type}: ${err?.message ?? err}`,
      );
    }
  }

  /** Fan-out version. Same payload to every recipient. Skips empty lists cheaply. */
  async dispatchMany(
    recipients: string[],
    input: Omit<DispatchInput, 'userId'>,
    tx?: Tx,
  ): Promise<void> {
    const unique = Array.from(new Set(recipients));
    if (!unique.length) return;
    const client = this.client(tx);
    try {
      await client.notification.createMany({
        data: unique.map((userId) => ({
          tenantId: input.tenantId,
          userId,
          type: input.type,
          title: input.title,
          body: input.body,
          relatedEntityType: input.relatedEntityType,
          relatedEntityId: input.relatedEntityId,
          data: input.data,
        })),
      });
      if (!tx) void this.emailCopies(unique, input);
    } catch (err: any) {
      this.log.warn(
        `Notification fan-out failed (n=${unique.length}, type=${input.type}): ${err?.message ?? err}`,
      );
    }
  }

  /**
   * The email copy of a notification, for the types that have one. Sent
   * after the in-app row, never inside a transaction (an email can't be
   * rolled back), only to a person's own contact address (the sign-in
   * alias receives no mail), and it never fails the action behind it.
   */
  private async emailCopies(
    userIds: string[],
    input: Omit<DispatchInput, 'userId'>,
  ): Promise<void> {
    const security = SECURITY_EMAILS.has(input.type);
    if (!security && !EVENT_EMAILS.has(input.type)) return;
    try {
      const users = await this.prisma.user.findMany({
        where: { id: { in: userIds }, status: 'ACTIVE' },
        select: {
          contactEmail: true,
          firstName: true,
          notificationPrefs: true,
        },
      });
      const content = {
        headline: input.title,
        details: input.body ? [input.body] : [],
        advice: security ? SECURITY_ADVICE : undefined,
        actionUrl: frontendUrl(FRONTEND_ROUTES.signIn),
      };
      for (const user of users) {
        const prefs = (user.notificationPrefs ?? {}) as { email?: boolean };
        if (!user.contactEmail || (!security && prefs.email === false)) {
          continue;
        }
        await this.email.sendNoticeEmail({
          to: user.contactEmail,
          firstName: user.firstName,
          ...content,
        });
      }
      for (const to of input.emailAlsoTo ?? []) {
        await this.email.sendNoticeEmail({ to, ...content });
      }
    } catch (err: any) {
      this.log.warn(
        `Email copy of ${input.type} not sent: ${err?.message ?? err}`,
      );
    }
  }

  // ── Audience helpers (cache-light; one query per call) ───────────────────

  /**
   * All active TENANT_ADMIN user ids for a tenant. Global admins don't act
   * on a tenant's queues (decision D-7), so they aren't told about them.
   */
  async tenantAdminIds(tenantId: string): Promise<string[]> {
    const users = await this.prisma.user.findMany({
      where: {
        tenantId,
        status: 'ACTIVE',
        roles: { some: { role: { name: 'TENANT_ADMIN' } } },
      },
      select: { id: true },
    });
    return users.map((u) => u.id);
  }

  /** Active managers currently assigned to the given warehouse. */
  async warehouseManagerIdsOf(
    tenantId: string,
    warehouseId: string,
  ): Promise<string[]> {
    const rows = await this.prisma.warehouseManagerAssignment.findMany({
      where: { tenantId, warehouseId, unassignedAt: null },
      select: { managerId: true },
    });
    return rows.map((r) => r.managerId);
  }

  // ── Composed shortcuts the call sites use ────────────────────────────────

  // These never reject. Call sites fire them with `void …` after the domain
  // write has committed, so a rejection here (e.g. a database blip during the
  // audience lookup) would be an unhandled rejection — which terminates the
  // process by default.

  async notifyTenantAdmins(
    tenantId: string,
    payload: Omit<DispatchInput, 'userId' | 'tenantId'>,
    tx?: Tx,
  ): Promise<void> {
    try {
      const ids = await this.tenantAdminIds(tenantId);
      await this.dispatchMany(ids, { tenantId, ...payload }, tx);
    } catch (err: any) {
      this.log.warn(
        `Tenant-admin notification failed (tenant=${tenantId}, type=${payload.type}): ${err?.message ?? err}`,
      );
    }
  }

  async notifyWarehouseManagersOf(
    tenantId: string,
    warehouseId: string,
    payload: Omit<DispatchInput, 'userId' | 'tenantId'>,
    tx?: Tx,
  ): Promise<void> {
    try {
      const ids = await this.warehouseManagerIdsOf(tenantId, warehouseId);
      await this.dispatchMany(ids, { tenantId, ...payload }, tx);
    } catch (err: any) {
      this.log.warn(
        `Warehouse-manager notification failed (warehouse=${warehouseId}, type=${payload.type}): ${err?.message ?? err}`,
      );
    }
  }

  /**
   * Every active user of a bank, in one insert (R-70). Never rejects, like
   * the other shortcuts.
   */
  async notifyFinancierOrg(
    financierOrgId: string,
    payload: Omit<DispatchInput, 'userId'>,
  ): Promise<void> {
    try {
      const users = await this.prisma.user.findMany({
        where: { financierOrgId, status: 'ACTIVE' },
        select: { id: true },
      });
      await this.dispatchMany(
        users.map((u) => u.id),
        payload,
      );
    } catch (err: any) {
      this.log.warn(
        `Bank notification failed (org=${financierOrgId}, type=${payload.type}): ${err?.message ?? err}`,
      );
    }
  }

  notifyUser(userId: string, payload: Omit<DispatchInput, 'userId'>, tx?: Tx) {
    return this.dispatch({ userId, ...payload }, tx);
  }
}
