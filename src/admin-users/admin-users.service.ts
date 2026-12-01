import {
  Injectable,
  NotFoundException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { SecurityService } from '../security/security.service';
import { maskEmail } from '../email/email.types';
import { Prisma, UserStatus } from '@prisma/client';
import { AuthService } from '../auth/auth.service';
import { DisableUserDto } from './dto/admin-users.dto';

/**
 * Person-level disable / enable — the "Amina quit / was fired / is
 * under investigation" tool. Distinct from tenant-level suspension
 * (which is the commercial lever against an EXTERNAL tenant org).
 *
 * Works across every role: TA, WM, CLIENT, FINANCIER, even another
 * GA. Only GLOBAL_ADMIN can call these endpoints. A disabled user
 * cannot sign in (guarded in AuthService.login by the USER_INACTIVE
 * check); existing JWTs remain valid until they expire — same
 * trade-off as tenant suspension.
 *
 * Two safety rails deliberately built in:
 *   • You can't disable yourself. Prevents a GA accidentally locking
 *     themselves out of their own console.
 *   • Enabling doesn't unblock the tenant if the tenant is suspended.
 *     A re-enabled TA at a SUSPENDED tenant still gets TENANT_SUSPENDED
 *     on their next sign-in attempt — tenant suspension is separate.
 */
@Injectable()
export class AdminUsersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auth: AuthService,
    private readonly sessions: SessionsService,
    private readonly security: SecurityService,
  ) {}

  async disableUser(
    callerUserId: string,
    targetUserId: string,
    dto: DisableUserDto,
  ) {
    if (callerUserId === targetUserId) {
      throw new BadRequestException({
        code: 'CANNOT_DISABLE_SELF',
        message: 'You cannot disable your own account.',
      });
    }
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        status: true,
        tenantId: true,
      },
    });
    if (!target) throw new NotFoundException('User not found');
    if (target.status === UserStatus.INACTIVE) {
      // Idempotent — already disabled → return current state.
      return this.projectUser(target.id);
    }
    // Platform-wide activity, in the target's home tenant so per-tenant
    // audit views pick it up too; written with the change (AUD-01).
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: targetUserId },
        data: { status: UserStatus.INACTIVE },
      }),
      this.prisma.activityLog.create({
        data: {
          tenantId: target.tenantId,
          userId: callerUserId,
          action: 'user.disabled',
          entityType: 'USER',
          entityId: target.id,
          description: dto.reason
            ? `${target.firstName} ${target.lastName} was disabled: ${dto.reason}`
            : `${target.firstName} ${target.lastName} was disabled`,
          metadata: {
            severity: 'WARNING',
            reason: dto.reason ?? null,
          } as Prisma.InputJsonValue,
        },
      }),
      // A disabled account is signed out everywhere, at once (AUTH-01).
      this.sessions.endAllFor([targetUserId], 'USER_DISABLED'),
    ]);

    return this.projectUser(target.id);
  }

  async enableUser(callerUserId: string, targetUserId: string) {
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        status: true,
        tenantId: true,
      },
    });
    if (!target) throw new NotFoundException('User not found');
    if (target.status === UserStatus.ACTIVE) {
      return this.projectUser(target.id);
    }
    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: targetUserId },
        data: { status: UserStatus.ACTIVE },
      }),
      this.prisma.activityLog.create({
        data: {
          tenantId: target.tenantId,
          userId: callerUserId,
          action: 'user.enabled',
          entityType: 'USER',
          entityId: target.id,
          description: `${target.firstName} ${target.lastName} was re-enabled`,
          metadata: { severity: 'INFO' } as Prisma.InputJsonValue,
        },
      }),
    ]);

    return this.projectUser(target.id);
  }

  /**
   * Recovery (FLOW-09): email a user the standard reset link, for example a
   * tenant admin who can't sign in. Audited.
   */
  async sendPasswordReset(callerUserId: string, targetUserId: string) {
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: { id: true, firstName: true, lastName: true, tenantId: true },
    });
    if (!target) throw new NotFoundException('User not found');
    // An invite if they've never signed in, else a reset (SEC-09).
    const sent = await this.auth.sendPasswordResetFor(target.id);
    await this.prisma.activityLog
      .create({
        data: {
          tenantId: target.tenantId,
          userId: callerUserId,
          action: 'user.password_reset_sent',
          entityType: 'USER',
          entityId: target.id,
          description: `A link to set a password was sent to ${target.firstName} ${target.lastName} (${sent.sentTo})`,
          metadata: {
            severity: 'INFO',
            sentTo: sent.sentTo,
            purpose: sent.purpose,
          } as Prisma.InputJsonValue,
        },
      })
      .catch(() => undefined);
    return sent;
  }

  /**
   * Correct a user's contact email (FLOW-09): where reset links, codes and
   * notices go. The sign-in email doesn't change. Audited with both
   * addresses.
   */
  async updateContactEmail(
    callerUserId: string,
    targetUserId: string,
    contactEmail: string,
  ) {
    const target = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        contactEmail: true,
        tenantId: true,
      },
    });
    if (!target) throw new NotFoundException('User not found');
    const next = contactEmail.trim().toLowerCase();
    if (next !== target.contactEmail) {
      await this.prisma.$transaction([
        this.prisma.user.update({
          where: { id: target.id },
          data: { contactEmail: next },
        }),
        this.prisma.activityLog.create({
          data: {
            tenantId: target.tenantId,
            userId: callerUserId,
            action: 'user.contact_email_changed',
            entityType: 'USER',
            entityId: target.id,
            description: `${target.firstName} ${target.lastName}'s contact email was changed`,
            metadata: {
              severity: 'WARNING',
              from: target.contactEmail,
              to: next,
            } as Prisma.InputJsonValue,
          },
        }),
      ]);
      // Both addresses hear about it, so the old one can raise the alarm if
      // the change wasn't wanted (B-5, B-15).
      this.security.notifyOwner(
        target.id,
        'CONTACT_EMAIL_CHANGED',
        'Your contact email was changed by an administrator',
        `Codes, links and notices now go to ${maskEmail(next)}.`,
        target.contactEmail ? { emailAlsoTo: [target.contactEmail] } : {},
      );
    }
    return this.projectUser(target.id);
  }

  private async projectUser(userId: string) {
    const u = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        email: true,
        contactEmail: true,
        status: true,
        tenantId: true,
        financierOrgId: true,
        updatedAt: true,
      },
    });
    if (!u) throw new NotFoundException('User not found');
    return u;
  }
}
