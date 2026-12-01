import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../prisma/prisma.service';
import { SessionsService } from '../sessions/sessions.service';
import { assertStrongPassword } from '../common/password-policy';
import { SecurityService } from '../security/security.service';
import { StorageService } from '../storage/storage.service';
import { UpdateProfileDto } from './dto/users.dto';

/**
 * The roles the caller can use right now: those they still hold, and that
 * their session carries. A suspended organisation's staff who are also
 * clients sign in with CLIENT only (AZ-06), so their staff roles don't
 * show; a role removed since sign-in doesn't either.
 */
export function usableRoles(
  held: { role: { name: string } }[],
  tokenRoles?: string[],
): string[] {
  const names = held.map((ur) => ur.role.name);
  return tokenRoles ? names.filter((r) => tokenRoles.includes(r)) : names;
}

@Injectable()
export class UsersService {
  constructor(
    private prisma: PrismaService,
    private security: SecurityService,
    private storage: StorageService,
    private sessions: SessionsService,
  ) {}

  async getMe(userId: string, tokenRoles?: string[], deskWarehouseId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        roles: { include: { role: true } },
        clientProfile: { select: { clientCode: true } },
      },
      // projectMe turns the PIN hash into a boolean; the hash itself is
      // omitted globally (PrismaService) and never returned.
      omit: { transactionPinHash: false },
    });
    if (!user) throw new NotFoundException('User not found');
    return this.projectMe(
      user,
      tokenRoles,
      await this.deskWarehouse(user.tenantId, deskWarehouseId),
    );
  }

  /**
   * AUTH-03: the warehouse a desk session was opened at (its `warehouseId`
   * claim); null for a personal sign-in.
   */
  private async deskWarehouse(tenantId: string, warehouseId?: string) {
    if (!warehouseId) return null;
    return this.prisma.warehouse.findFirst({
      where: { id: warehouseId, tenantId },
      select: { id: true, name: true, code: true },
    });
  }

  async updateMe(
    dto: UpdateProfileDto,
    userId: string,
    tokenRoles?: string[],
    deskWarehouseId?: string,
  ) {
    // Validate the photo URL came from our own storage layer. Empty string
    // is allowed and means "clear the photo" — assertOwnedUrls skips empty
    // entries silently, so we explicitly let through "" by only passing
    // truthy values through the validator.
    if (dto.profilePhotoUrl && dto.profilePhotoUrl.length > 0) {
      await this.storage.assertOwnedUrls([dto.profilePhotoUrl]);
    }

    // Normalise "" on the photo field → null so we don't persist empty
    // strings; the schema's `profilePhotoUrl` is nullable, not "".
    const normalisedPhotoUrl =
      dto.profilePhotoUrl === undefined
        ? undefined
        : dto.profilePhotoUrl === ''
          ? null
          : dto.profilePhotoUrl;

    // The user + the ClientProfile (if any) need to stay in sync on
    // profilePhotoUrl — at creation time the WM writes the same URL to
    // both, and any update from /me would otherwise drift the two copies.
    // The WM's client-detail view reads ClientProfile.profilePhotoUrl
    // and the client's own settings read User.profilePhotoUrl. Mirroring
    // here keeps both surfaces showing the same image.
    const updated = await this.prisma.$transaction(async (tx) => {
      const u = await tx.user.update({
        where: { id: userId },
        data: {
          ...dto,
          profilePhotoUrl: normalisedPhotoUrl,
        },
        include: {
          roles: { include: { role: true } },
          clientProfile: { select: { clientCode: true } },
        },
        // Same opt-in as getMe. Queries on a transaction client aren't
        // type-checked against the global omit, so without this the PIN
        // flag would silently read false.
        omit: { transactionPinHash: false },
      });
      if (dto.profilePhotoUrl !== undefined) {
        // Best-effort: not every user has a ClientProfile (e.g. WMs,
        // admins). updateMany with a userId filter is a no-op when no
        // row matches — cheaper than a findFirst + conditional update.
        await tx.clientProfile.updateMany({
          where: { userId },
          data: { profilePhotoUrl: normalisedPhotoUrl },
        });
      }
      return u;
    });
    return this.projectMe(
      updated,
      tokenRoles,
      await this.deskWarehouse(updated.tenantId, deskWarehouseId),
    );
  }

  /**
   * Shared projection for both `GET /users/me` and `PATCH /users/me` so the
   * shape stays in lock-step. Includes the security posture (`transactionPinSet`
   * + `twoFactorEnabled`) so the settings page and the transaction-submit
   * forms can branch off a single fetch. The PIN hash is NEVER returned —
   * only the boolean projection.
   */
  private projectMe(
    user: {
      id: string;
      tenantId: string;
      email: string;
      firstName: string;
      lastName: string;
      middleName: string | null;
      contactEmail: string | null;
      phoneNumber: string | null;
      status: string;
      profilePhotoUrl: string | null;
      transactionPinHash: string | null;
      transactionPinUpdatedAt: Date | null;
      twoFactorEnabled: boolean;
      twoFactorEnabledAt: Date | null;
      termsAcceptedVersion: string | null;
      roles: { role: { name: string } }[];
      clientProfile?: { clientCode: string } | null;
    },
    tokenRoles?: string[],
    warehouse: { id: string; name: string; code: string | null } | null = null,
  ) {
    return {
      id: user.id,
      tenantId: user.tenantId,
      // AUTH-03: set only for a warehouse-desk session.
      warehouseId: warehouse?.id ?? null,
      warehouse,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      middleName: user.middleName,
      contactEmail: user.contactEmail,
      phoneNumber: user.phoneNumber,
      status: user.status,
      // A client's own code, for the ID card (R-29); null for staff.
      clientCode: user.clientProfile?.clientCode ?? null,
      // Profile photo. Null when none uploaded — FE renders a placeholder
      // avatar. The URL is fetched with `Authorization: Bearer <jwt>` and
      // converted to a Blob URL for <img src>, same convention as any
      // other file served by /files/*.
      profilePhotoUrl: user.profilePhotoUrl,
      roles: usableRoles(user.roles, tokenRoles),
      // Security posture — drives the settings page and the transaction
      // submit forms. `transactionPinSet` is a projection of the hash's
      // presence so the FE never sees the hash itself.
      transactionPinSet: !!user.transactionPinHash,
      transactionPinUpdatedAt: user.transactionPinUpdatedAt,
      twoFactorEnabled: user.twoFactorEnabled,
      twoFactorEnabledAt: user.twoFactorEnabledAt,
      // The privacy notice and terms (S-3): `required` until this person
      // accepts the current version (POST /users/me/accept-terms).
      termsAcceptance: termsAcceptanceOf(user.termsAcceptedVersion),
    };
  }

  /** Records that the person accepted the current terms (S-3). */
  async acceptTerms(userId: string, version: string) {
    const current = currentTermsVersion();
    if (!current || version !== current) {
      throw new BadRequestException({
        code: 'TERMS_VERSION_MISMATCH',
        message: current
          ? `The current terms are version ${current}. Show those and accept them.`
          : 'There are no terms to accept.',
        currentVersion: current,
      });
    }
    await this.prisma.user.update({
      where: { id: userId },
      data: { termsAcceptedVersion: version, termsAcceptedAt: new Date() },
    });
    return termsAcceptanceOf(version);
  }

  /**
   * In-app password rotation. Gated by THREE proofs:
   *   1. Current password — proves "you knew it before" (session-thief check).
   *   2. OTP delivered to the user's contactEmail — proves "you control the
   *      mailbox" (the actual anti-WM-impersonation gate; a session-thief
   *      without inbox access can't pass this).
   *   3. New-password strength + not-same-as-current.
   *
   * The OTP is consumed via SecurityService.consumeOtp which is the same
   * code path that gates withdrawals/loans/trades — same error shapes
   * (OTP_INVALID with attemptsRemaining, OTP_EXPIRED, OTP_EXHAUSTED).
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
    if (!(await bcrypt.compare(currentPassword, user.password))) {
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
    return { success: true, message: 'Password changed successfully' };
  }

  async getPreferences(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { notificationPrefs: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const prefs = (user.notificationPrefs as Record<string, boolean>) ?? {};
    return {
      emailNotifications: prefs.email ?? true,
      smsNotifications: prefs.sms ?? false,
      inAppNotifications: prefs.inApp ?? true,
    };
  }

  async updatePreferences(
    userId: string,
    body: { emailNotifications?: boolean; smsNotifications?: boolean; inAppNotifications?: boolean },
  ) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { notificationPrefs: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const current = (user.notificationPrefs as Record<string, boolean>) ?? {};
    const updated = {
      ...current,
      ...(body.emailNotifications !== undefined && { email: body.emailNotifications }),
      ...(body.smsNotifications !== undefined && { sms: body.smsNotifications }),
      ...(body.inAppNotifications !== undefined && { inApp: body.inAppNotifications }),
    };
    await this.prisma.user.update({
      where: { id: userId },
      data: { notificationPrefs: updated },
    });
    return {
      emailNotifications: updated.email ?? true,
      smsNotifications: updated.sms ?? false,
      inAppNotifications: updated.inApp ?? true,
    };
  }
}

/** The terms version people must accept (TERMS_VERSION); none if unset. */
export function currentTermsVersion(): string | null {
  return process.env.TERMS_VERSION?.trim() || null;
}

function termsAcceptanceOf(accepted: string | null) {
  const version = currentTermsVersion();
  return {
    version,
    acceptedVersion: accepted,
    required: !!version && accepted !== version,
  };
}
