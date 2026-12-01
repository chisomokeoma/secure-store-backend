import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ConflictException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import {
  PasswordLinksService,
  SentLink,
} from '../password-links/password-links.service';
import { StorageService } from '../storage/storage.service';
import { NotificationsService } from '../notifications/notifications.service';
import { InventoryLedgerService } from '../inventory/inventory-ledger.service';
import { withSerializableTx } from '../inventory/inventory.tx';
import { rejectPendingPledges } from '../pledges/pledge-transitions';
import {
  CreateFinancierOrgDto,
  InviteFinancierUserDto,
  UpdateFinancierOrgDto,
  OffboardFinancierOrgDto,
} from './dto/financier-orgs.dto';
import {
  FinancierOrgStatus,
  LienStatus,
  Prisma,
  UserStatus,
  WarehouseLinkStatus,
} from '@prisma/client';

/**
 * TA-facing management of FinancierOrg entities. Matches the FE's
 * adminFinancierRoutes contract in src/api/endpoints/collateral.ts:
 *   POST   /admin/financiers                    — create org + first user
 *   GET    /admin/financiers                    — list w/ counts
 *   POST   /admin/financiers/:id/suspend        — flip to SUSPENDED
 *   POST   /admin/financiers/:id/reactivate     — flip to ACTIVE
 *   POST   /admin/financiers/:id/users          — invite additional user
 *   GET    /admin/financiers/:id/users          — list team
 *
 * Invite pattern mirrors ManagersService.createManager: server derives
 * `firstname.lastname@securestore.com` login alias, generates 12-char
 * temp password, emails both to the user's real inbox (`contactEmail`).
 * The first user rotates the password voluntarily via /me/change-password
 * (no forced-first-rotation gate yet — noted as follow-up).
 */
@Injectable()
export class FinancierOrgsService {
  private readonly log = new Logger(FinancierOrgsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    private readonly storage: StorageService,
    private readonly ledger: InventoryLedgerService,
    private readonly sessions: SessionsService,
    private readonly links: PasswordLinksService,
  ) {}

  // ─── Helpers (mirror ManagersService) ──────────────────────────────────

  private async deriveLoginEmail(
    firstName: string,
    lastName: string,
  ): Promise<string> {
    const base = `${firstName.toLowerCase()}.${lastName.toLowerCase()}`.replace(
      /\s+/g,
      '',
    );
    const domain = 'securestore.com';
    const candidate = `${base}@${domain}`;
    const existing = await this.prisma.user.findUnique({
      where: { email: candidate },
    });
    if (!existing) return candidate;
    for (let i = 2; i <= 99; i++) {
      const suffixed = `${base}${i}@${domain}`;
      const conflict = await this.prisma.user.findUnique({
        where: { email: suffixed },
      });
      if (!conflict) return suffixed;
    }
    throw new ConflictException(
      'Cannot generate a unique login email for this name combination',
    );
  }

  private async requireFinancierRole() {
    const role = await this.prisma.role.findUnique({
      where: { name: 'FINANCIER' },
    });
    if (!role) {
      throw new BadRequestException(
        'FINANCIER role not configured. Run seed.',
      );
    }
    return role;
  }

  /**
   * Emails a new bank user the link to set their password (SEC-09), and
   * notifies them in the app. A failed send leaves the account in place;
   * the global admin can send a new link (POST /admin/users/:id/password-reset).
   */
  private async invite(
    tenantId: string,
    user: {
      id: string;
      email: string;
      contactEmail: string | null;
      firstName: string;
    },
    financierOrgName: string,
  ): Promise<SentLink | null> {
    const sent = await this.links
      .sendInvite(user, {
        invitedBy: 'SecureStore',
        reference: { label: 'Bank', value: financierOrgName },
      })
      .catch((err: Error) => {
        this.log.error(
          `Invite for bank user ${user.id} not sent: ${err.message}`,
        );
        return null;
      });
    void this.notifications
      .notifyUser(user.id, {
        tenantId,
        type: 'CLIENT_CREDENTIALS_ISSUED',
        title: 'Welcome — your SecureStore account is live',
        body: `Sign in with ${user.email}, once you've set your password from the email we sent, to start receiving pledges for ${financierOrgName}.`,
        relatedEntityType: 'financier_org',
        relatedEntityId: user.id,
      })
      .catch(() => undefined);
    return sent;
  }

  // ─── Create ────────────────────────────────────────────────────────────

  async createFinancierOrg(
    dto: CreateFinancierOrgDto,
    callerTenantId: string,
    callerUserId: string,
  ) {
    // Stored document links are opened by admins with their bearer token,
    // so each must be a file this platform issued (see assertOwnedUpload).
    const licenseDocUrl = await this.storage.acceptDocumentUrl(
      dto.licenseDocUrl,
      { kinds: ['LICENSE_DOC'], tenantId: callerTenantId },
    );
    const logoUrl = await this.storage.acceptDocumentUrl(dto.logoUrl, {
      kinds: ['PROFILE_PHOTO', 'WAREHOUSE_PHOTO', 'OTHER'],
      tenantId: callerTenantId,
    });

    // Global name uniqueness (financier names are recognisable brands —
    // no two "Beige Bank" rows anywhere on the platform).
    const existing = await this.prisma.financierOrg.findFirst({
      where: { name: dto.name },
    });
    if (existing) {
      throw new ConflictException({
        code: 'FINANCIER_ORG_NAME_TAKEN',
        message: `A financier named "${dto.name}" already exists`,
      });
    }

    const financierRole = await this.requireFinancierRole();
    const loginEmail = await this.deriveLoginEmail(
      dto.firstUser.firstName,
      dto.firstUser.lastName,
    );
    // Nobody knows this password: the user sets theirs from the invite.
    const hashedPassword = await this.links.unknowablePasswordHash();

    // Financier users are platform-level, not tenant-scoped. Until
    // User.tenantId becomes nullable (a broader refactor), we anchor
    // new financier users to a "platform tenant" placeholder — for now
    // that's whatever tenant exists (the seeded SecureStore tenant). The
    // tenantId on financier users is semantically meaningless — every
    // financier-facing query uses `financierOrgId` instead.
    const platformTenant = await this.prisma.tenant.findFirst({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!platformTenant) {
      throw new BadRequestException(
        'No tenant exists to anchor the financier user. Run the main seed first.',
      );
    }

    const { org, user } = await this.prisma.$transaction(async (tx) => {
      const org = await tx.financierOrg.create({
        data: {
          name: dto.name,
          licenseNumber: dto.licenseNumber,
          licenseDocUrl,
          logoUrl,
          contactEmail: dto.contactEmail,
          phoneNumber: dto.phoneNumber,
          address: dto.address,
          tin: dto.tin,
          regulator: dto.regulator,
          website: dto.website,
          status: FinancierOrgStatus.ACTIVE,
        },
      });
      const user = await tx.user.create({
        data: {
          tenantId: platformTenant.id,
          email: loginEmail,
          password: hashedPassword,
          firstName: dto.firstUser.firstName,
          lastName: dto.firstUser.lastName,
          // FE's `email` field on the first-user block is the person's
          // REAL email address. Store as User.contactEmail — same
          // convention as WMs / clients — so /email/sendWelcomeEmail
          // + OTP delivery flows both target it.
          contactEmail: dto.firstUser.email,
          status: UserStatus.ACTIVE,
          financierOrgId: org.id,
          roles: { create: { roleId: financierRole.id } },
        },
      });
      // For the GA System Activity feed: platform-level, so no tenant, and
      // attributed to the admin who onboarded the bank (AUD-01), written
      // with it.
      await tx.activityLog.create({
        data: {
          tenantId: null,
          userId: callerUserId,
          action: 'financier.created',
          entityType: 'FINANCIER_ORG',
          entityId: org.id,
          description: `${org.name} was onboarded as a financier`,
          metadata: {
            severity: 'INFO',
            firstUserId: user.id,
          } as Prisma.InputJsonValue,
        },
      });
      return { org, user };
    });

    const invite = await this.invite(platformTenant.id, user, org.name);

    // FE FinancierOrgAdminItem, plus the sign-in email and where the invite
    // went (null if it couldn't be sent: send a new link from Users).
    const withCounts = await this.loadForAdminList(org.id);
    return {
      financierOrg: this.projectAdminItem(withCounts!),
      credentials: { userId: user.id, email: loginEmail },
      invite,
    };
  }

  // ─── Update (basic-KYC edit) ────────────────────────────────────────────

  async updateFinancierOrg(
    id: string,
    dto: UpdateFinancierOrgDto,
    callerTenantId: string,
    callerUserId: string,
  ) {
    const org = await this.prisma.financierOrg.findUnique({ where: { id } });
    if (!org) throw new NotFoundException('Financier not found');

    const licenseDocUrl = await this.storage.acceptDocumentUrl(
      dto.licenseDocUrl,
      {
        kinds: ['LICENSE_DOC'],
        tenantId: callerTenantId,
        current: org.licenseDocUrl,
      },
    );
    const logoUrl = await this.storage.acceptDocumentUrl(dto.logoUrl, {
      kinds: ['PROFILE_PHOTO', 'WAREHOUSE_PHOTO', 'OTHER'],
      tenantId: callerTenantId,
      current: org.logoUrl,
    });

    // If rename requested, enforce global name uniqueness (ignoring self).
    if (dto.name && dto.name !== org.name) {
      const clash = await this.prisma.financierOrg.findFirst({
        where: { name: dto.name, id: { not: id } },
      });
      if (clash) {
        throw new ConflictException({
          code: 'FINANCIER_ORG_NAME_TAKEN',
          message: `A financier named "${dto.name}" already exists`,
        });
      }
    }

    const data: Prisma.FinancierOrgUpdateInput = {
      ...(dto.name !== undefined && { name: dto.name }),
      ...(dto.licenseNumber !== undefined && {
        licenseNumber: dto.licenseNumber,
      }),
      ...(logoUrl !== undefined && { logoUrl }),
      ...(licenseDocUrl !== undefined && { licenseDocUrl }),
      ...(dto.contactEmail !== undefined && {
        contactEmail: dto.contactEmail,
      }),
      ...(dto.phoneNumber !== undefined && {
        phoneNumber: dto.phoneNumber,
      }),
      ...(dto.address !== undefined && { address: dto.address }),
      ...(dto.tin !== undefined && { tin: dto.tin }),
      ...(dto.regulator !== undefined && { regulator: dto.regulator }),
      ...(dto.website !== undefined && { website: dto.website }),
    };
    // The edit and who made it, together (AUD-01).
    await this.prisma.$transaction(async (tx) => {
      await tx.financierOrg.update({ where: { id }, data });
      await tx.activityLog.create({
        data: {
          tenantId: null,
          userId: callerUserId,
          action: 'financier.updated',
          entityType: 'FINANCIER_ORG',
          entityId: id,
          description: `${org.name}'s details were edited`,
          metadata: {
            severity: 'INFO',
            fields: Object.keys(data),
          } as Prisma.InputJsonValue,
        },
      });
    });
    const refreshed = await this.loadForAdminList(id);
    return this.projectAdminItem(refreshed!);
  }

  // ─── Read ──────────────────────────────────────────────────────────────

  async listFinancierOrgs(query: {
    search?: string;
    status?: string;
    page?: string;
    limit?: string;
  }) {
    const page = Math.max(1, parseInt(query.page || '1', 10));
    const limit = Math.min(100, Math.max(1, parseInt(query.limit || '20', 10)));

    const where: any = {};
    if (query.status) where.status = query.status;
    if (query.search) {
      where.OR = [
        { name: { contains: query.search, mode: 'insensitive' } },
        { licenseNumber: { contains: query.search, mode: 'insensitive' } },
      ];
    }

    const [orgs, total] = await Promise.all([
      this.prisma.financierOrg.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: this.adminItemInclude,
      }),
      this.prisma.financierOrg.count({ where }),
    ]);

    return {
      items: orgs.map((o) => this.projectAdminItem(o)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getFinancierOrg(id: string) {
    const org = await this.prisma.financierOrg.findUnique({
      where: { id },
      include: this.adminItemInclude,
    });
    if (!org) throw new NotFoundException('Financier not found');
    return this.projectAdminItem(org);
  }

  /**
   * A bank's users. Their sign-in emails and contact details are for global
   * admins only; a tenant admin sees who they are and whether they're
   * active (EXP-05, decision D-7).
   */
  async listFinancierOrgUsers(id: string, opts: { withContacts: boolean }) {
    const org = await this.prisma.financierOrg.findUnique({
      where: { id },
      select: { id: true },
    });
    if (!org) throw new NotFoundException('Financier not found');

    return this.prisma.user.findMany({
      where: { financierOrgId: id },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: opts.withContacts,
        contactEmail: opts.withContacts,
        phoneNumber: opts.withContacts,
        profilePhotoUrl: true,
        status: true,
        createdAt: true,
      },
    });
  }

  // ─── Suspend / Reactivate / Offboard ────────────────────────────────────
  //
  // Three distinct actions with distinct semantics:
  //   • suspend    → reversible pause. Existing liens remain manageable.
  //   • reactivate → undo suspend.
  //   • offboard   → terminal. Blocked if any active liens exist. No
  //                  reactivation path.
  //
  // Explicit verb endpoints (rather than one PATCH { status: ... }) give
  // intent-carrying URLs that surface cleanly in audit logs and let each
  // action carry its own required payload (e.g. offboard's mandatory
  // reason).

  async suspendFinancierOrg(id: string, callerUserId: string) {
    const org = await this.prisma.financierOrg.findUnique({ where: { id } });
    if (!org) throw new NotFoundException('Financier not found');
    if (org.status === FinancierOrgStatus.OFFBOARDED) {
      throw new BadRequestException(
        'Cannot suspend an offboarded financier — offboarding is terminal.',
      );
    }
    if (org.status === FinancierOrgStatus.SUSPENDED) {
      const current = await this.loadForAdminList(id);
      return this.projectAdminItem(current!);
    }
    await this.prisma.$transaction([
      this.prisma.financierOrg.update({
        where: { id },
        data: { status: FinancierOrgStatus.SUSPENDED },
      }),
      this.prisma.activityLog.create({
        data: {
          tenantId: null,
          userId: callerUserId,
          action: 'financier.suspended',
          entityType: 'FINANCIER_ORG',
          entityId: id,
          description: `${org.name} was suspended`,
          metadata: { severity: 'WARNING' } as Prisma.InputJsonValue,
        },
      }),
    ]);
    const updated = await this.loadForAdminList(id);
    return this.projectAdminItem(updated!);
  }

  async reactivateFinancierOrg(id: string, callerUserId: string) {
    const org = await this.prisma.financierOrg.findUnique({ where: { id } });
    if (!org) throw new NotFoundException('Financier not found');
    if (org.status === FinancierOrgStatus.OFFBOARDED) {
      throw new BadRequestException(
        'Cannot reactivate an offboarded financier — offboarding is terminal. Create a new financier org instead.',
      );
    }
    if (org.status === FinancierOrgStatus.ACTIVE) {
      const current = await this.loadForAdminList(id);
      return this.projectAdminItem(current!);
    }
    await this.prisma.$transaction([
      this.prisma.financierOrg.update({
        where: { id },
        data: { status: FinancierOrgStatus.ACTIVE },
      }),
      this.prisma.activityLog.create({
        data: {
          tenantId: null,
          userId: callerUserId,
          action: 'financier.reactivated',
          entityType: 'FINANCIER_ORG',
          entityId: id,
          description: `${org.name} was reactivated`,
          metadata: { severity: 'INFO' } as Prisma.InputJsonValue,
        },
      }),
    ]);
    const updated = await this.loadForAdminList(id);
    return this.projectAdminItem(updated!);
  }

  /**
   * Terminal offboard — flips status to OFFBOARDED and refuses if the
   * financier still holds active liens (which would strand real
   * collateral commitments). Reason is mandatory and lands in the audit
   * trail via the reason field on any subsequent operations that
   * reference this org.
   */
  async offboardFinancierOrg(
    id: string,
    dto: OffboardFinancierOrgDto,
    adminUserId?: string,
  ) {
    const org = await this.prisma.financierOrg.findUnique({ where: { id } });
    if (!org) throw new NotFoundException('Financier not found');
    if (org.status === FinancierOrgStatus.OFFBOARDED) {
      // Idempotent — already offboarded → return current state.
      const current = await this.loadForAdminList(id);
      return this.projectAdminItem(current!);
    }

    // One transaction: offboard the org, re-check liens, reject its
    // pending pledges everywhere (releasing their goods), close its
    // warehouse links and deactivate its users (SEC-08). A pledge
    // acceptance needs an ACTIVE org in its own transaction, so it can't
    // create a lien after this commits.
    const rejected = await withSerializableTx(
      this.prisma,
      async (tx) => {
        const moved = await tx.financierOrg.updateMany({
          where: { id, status: { not: FinancierOrgStatus.OFFBOARDED } },
          data: { status: FinancierOrgStatus.OFFBOARDED },
        });
        if (moved.count === 0) return null;
        // Block if any active liens exist. RELEASED / FORCE_RELEASED are
        // fine (historical). ACTIVE / PARTIALLY_RELEASED block — those are
        // live commitments that can't be orphaned.
        const activeLiens = await tx.lien.count({
          where: {
            financierOrgId: id,
            status: { in: [LienStatus.ACTIVE, LienStatus.PARTIALLY_RELEASED] },
          },
        });
        if (activeLiens > 0) {
          throw new ConflictException({
            code: 'ACTIVE_LIENS_EXIST',
            message: `Cannot offboard: this financier holds ${activeLiens} active lien(s). Release them first (or force-release via /admin/liens/:id/force-release for exceptional cases).`,
            activeLienCount: activeLiens,
          });
        }
        // Pending requests read as rejected, active links as offboarded; a
        // tenant admin can no longer approve either.
        await tx.warehouseLink.updateMany({
          where: {
            financierOrgId: id,
            status: {
              in: [WarehouseLinkStatus.PENDING, WarehouseLinkStatus.ACTIVE],
            },
          },
          data: {
            status: WarehouseLinkStatus.OFFBOARDED,
            decidedById: adminUserId ?? null,
            decidedAt: new Date(),
            decisionReason: `${org.name} was offboarded.`,
          },
        });
        // Sign-in refuses them from now on, and their sessions end now
        // (AUTH-01). Every /financier route also checks the org's status.
        await tx.user.updateMany({
          where: {
            financierOrgId: id,
            status: { not: UserStatus.DEACTIVATED },
          },
          data: { status: UserStatus.DEACTIVATED },
        });
        const bankUsers = await tx.user.findMany({
          where: { financierOrgId: id },
          select: { id: true },
        });
        await this.sessions.endAllFor(
          bankUsers.map((u) => u.id),
          'BANK_OFFBOARDED',
          { tx },
        );
        // The durable audit record for the offboard, with who did it and
        // why, written with it (AUD-01). Platform-level, so no tenant.
        await tx.activityLog.create({
          data: {
            tenantId: null,
            userId: adminUserId ?? null,
            action: 'financier.offboarded',
            entityType: 'FINANCIER_ORG',
            entityId: id,
            description: `${org.name} was offboarded: ${dto.reason}`,
            metadata: {
              severity: 'WARNING',
              reason: dto.reason,
            } as Prisma.InputJsonValue,
          },
        });
        return rejectPendingPledges(
          tx,
          this.ledger,
          { financierOrgId: id },
          `${org.name} was offboarded.`,
          adminUserId,
        );
        // Rejecting many pending pledges is one transaction; allow for it.
      },
      { timeoutMs: 60_000 },
    );
    if (rejected === null) {
      // Offboarded by a concurrent request — same answer as above.
      const current = await this.loadForAdminList(id);
      return this.projectAdminItem(current!);
    }
    for (const p of rejected) {
      void this.notifications
        .notifyUser(p.clientId, {
          tenantId: p.tenantId,
          type: 'PLEDGE_REJECTED',
          title: `Pledge rejected — ${org.name} was offboarded`,
          body: `Your pending pledge of ${p.quantity.toString()} ${p.unit} was rejected because ${org.name} was offboarded. The volume is available again.`,
          relatedEntityType: 'pledge',
          relatedEntityId: p.id,
        })
        .catch(() => undefined);
    }
    // Notify all users of the offboarded org so they know their access
    // is about to lapse. Best-effort — a notification failure does not
    // reverse the offboard.
    void this.prisma.user
      .findMany({
        where: { financierOrgId: id },
        select: { id: true, tenantId: true },
      })
      .then((users) => {
        for (const u of users) {
          if (!u.tenantId) continue;
          void this.notifications.notifyUser(u.id, {
            tenantId: u.tenantId,
            type: 'WAREHOUSE_LINK_REJECTED', // TODO: add FINANCIER_OFFBOARDED type
            title: `${org.name} has been offboarded`,
            body: dto.reason,
            relatedEntityType: 'financierOrg',
            relatedEntityId: id,
          }).catch(() => undefined);
        }
      })
      .catch(() => undefined);

    const updated = await this.loadForAdminList(id);
    return this.projectAdminItem(updated!);
  }

  // ─── Invite additional user ────────────────────────────────────────────

  async inviteFinancierUser(
    financierOrgId: string,
    dto: InviteFinancierUserDto,
    callerUserId: string,
  ) {
    const org = await this.prisma.financierOrg.findUnique({
      where: { id: financierOrgId },
    });
    if (!org) throw new NotFoundException('Financier not found');
    if (org.status === FinancierOrgStatus.OFFBOARDED) {
      throw new BadRequestException(
        'Cannot invite users to an offboarded financier org.',
      );
    }
    if (org.status === FinancierOrgStatus.SUSPENDED) {
      throw new BadRequestException(
        'Cannot invite users to a suspended financier org. Reactivate first.',
      );
    }

    const financierRole = await this.requireFinancierRole();
    const loginEmail = await this.deriveLoginEmail(dto.firstName, dto.lastName);
    // Nobody knows this password: the user sets theirs from the invite.
    const hashedPassword = await this.links.unknowablePasswordHash();

    // Same platform-tenant anchor as create (see comment there).
    const platformTenant = await this.prisma.tenant.findFirst({
      select: { id: true },
      orderBy: { createdAt: 'asc' },
    });
    if (!platformTenant) {
      throw new BadRequestException(
        'No tenant exists to anchor the financier user.',
      );
    }

    const user = await this.prisma.$transaction(async (tx) => {
      const user = await tx.user.create({
        data: {
          tenantId: platformTenant.id,
          email: loginEmail,
          password: hashedPassword,
          firstName: dto.firstName,
          lastName: dto.lastName,
          contactEmail: dto.email,
          status: UserStatus.ACTIVE,
          financierOrgId,
          roles: { create: { roleId: financierRole.id } },
        },
      });
      // Who gave this person access to the bank (AUD-01).
      await tx.activityLog.create({
        data: {
          tenantId: null,
          userId: callerUserId,
          action: 'financier.user_invited',
          entityType: 'USER',
          entityId: user.id,
          description: `${user.firstName} ${user.lastName} was invited to ${org.name}`,
          metadata: {
            severity: 'INFO',
            financierOrgId,
          } as Prisma.InputJsonValue,
        },
      });
      return user;
    });

    const invite = await this.invite(platformTenant.id, user, org.name);

    return {
      user: {
        id: user.id,
        firstName: user.firstName,
        lastName: user.lastName,
        contactEmail: user.contactEmail,
      },
      credentials: { email: loginEmail },
      invite,
    };
  }

  // ─── Projections ───────────────────────────────────────────────────────
  //
  // Matches FE FinancierOrgAdminItem in src/api/types/collateral.ts:
  //   { id, name, licenseNumber, logoUrl, status, lienCount,
  //     warehouseCount, createdAt }
  //
  // lienCount   — live liens (ACTIVE or PARTIALLY_RELEASED)
  // warehouseCount — active warehouse links (excludes PENDING / OFFBOARDED)

  private readonly adminItemInclude = {
    _count: {
      select: {
        liens: {
          where: {
            status: {
              in: [LienStatus.ACTIVE, LienStatus.PARTIALLY_RELEASED],
            },
          },
        },
        warehouseLinks: { where: { status: 'ACTIVE' as const } },
      },
    },
  };

  private async loadForAdminList(id: string) {
    return this.prisma.financierOrg.findUnique({
      where: { id },
      include: this.adminItemInclude,
    });
  }

  private projectAdminItem(o: {
    id: string;
    name: string;
    licenseNumber: string | null;
    licenseDocUrl: string | null;
    logoUrl: string | null;
    contactEmail: string | null;
    phoneNumber: string | null;
    address: string | null;
    tin: string | null;
    regulator: string | null;
    website: string | null;
    status: FinancierOrgStatus;
    createdAt: Date;
    _count: { liens: number; warehouseLinks: number };
  }) {
    return {
      id: o.id,
      name: o.name,
      // FE renders "Not provided" when this is falsy (empty string
      // included). Keep the empty-string fallback so old FE bindings
      // that expected string-not-null keep working.
      licenseNumber: o.licenseNumber ?? '',
      licenseDocUrl: o.licenseDocUrl,
      logoUrl: o.logoUrl,
      contactEmail: o.contactEmail,
      phoneNumber: o.phoneNumber,
      address: o.address,
      // Extra fields NOT in the FE FinancierOrgAdminItem contract but
      // returned harmlessly — TypeScript at the FE ignores unknown
      // extras. Kept surfaced so future admin screens don't need
      // another BE change to consume them.
      tin: o.tin,
      regulator: o.regulator,
      website: o.website,
      status: o.status,
      lienCount: o._count.liens,
      warehouseCount: o._count.warehouseLinks,
      createdAt: o.createdAt,
    };
  }
}
