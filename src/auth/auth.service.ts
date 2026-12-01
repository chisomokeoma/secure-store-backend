import {
  Injectable,
  BadRequestException,
  ForbiddenException,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { ACCESS_TOKEN_TYP } from './token-config';
import { passwordMatches } from './password-check';
import { SessionsService } from '../sessions/sessions.service';
import { SecurityService } from '../security/security.service';
import {
  PasswordLinksService,
  sha256,
} from '../password-links/password-links.service';
import { assertStrongPassword } from '../common/password-policy';

// Bcrypt cost factor. 10 is fine for general web auth.
const BCRYPT_ROUNDS = 10;

@Injectable()
export class AuthService {
  private readonly log = new Logger(AuthService.name);

  constructor(
    private prisma: PrismaService,
    private jwt: JwtService,
    private sessions: SessionsService,
    private links: PasswordLinksService,
    private security: SecurityService,
  ) {}

  // ── login ────────────────────────────────────────────────────────────────
  async login(
    rawEmail: string,
    password: string,
    client: { ipAddress?: string; userAgent?: string } = {},
  ) {
    // AUTH-02: sign-in emails are stored lower-case (every create path
    // derives them), so match them the way forgotPassword does.
    const email = rawEmail.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      // The password hash is omitted globally (PrismaService); login is one
      // of the few places allowed to read it.
      omit: { password: false },
      include: {
        roles: { include: { role: true } },
        // Load tenant status + type. `type` distinguishes INTERNAL
        // (SecureStore's own operations — not suspendable) from EXTERNAL
        // (paying customer collateral managers — subject to commercial
        // gating). Financier users have `tenant` populated too via the
        // platform-tenant placeholder, but they're exempt regardless.
        tenant: { select: { status: true, type: true } },
        financierOrg: { select: { status: true } },
      },
    });
    // AUTH-02: wrong credentials are 401; a known but blocked account is
    // 403 with a code (below). An unknown email still costs a bcrypt
    // comparison, so timing doesn't tell which accounts exist (B-33).
    if (!(await passwordMatches(password, user?.password)) || !user) {
      throw new UnauthorizedException('Invalid email or password');
    }

    // ── Guard 0: the user's bank was offboarded (SEC-08) ──────────────
    // Offboarding also deactivates the bank's users; checking the bank
    // names the real reason, and still holds for anyone re-enabled by hand.
    if (user.financierOrg?.status === 'OFFBOARDED') {
      throw new ForbiddenException({
        code: 'ORG_OFFBOARDED',
        message:
          'Your organisation has been offboarded. Please contact the platform administrator.',
      });
    }

    // ── Guard 1: person-level disable ──────────────────────────────────
    // Any GA can flip a user's status via POST /admin/users/:id/disable
    // (the "Amina quit / was fired / is under investigation" tool). This
    // check applies to EVERY role — even platform users — because
    // person-level disable is universal.
    if (user.status !== 'ACTIVE') {
      throw new ForbiddenException({
        code: 'USER_INACTIVE',
        message:
          'Your account has been disabled. Please contact an administrator.',
      });
    }

    const roles = user.roles.map((ur) => ur.role.name);

    // ── Guard 2: tenant-level (org) suspension ────────────────────────
    // The COMMERCIAL lever: GA suspends a delinquent EXTERNAL tenant to
    // pause the licensing relationship. Blast-radius rules:
    //
    //   Exempt from this gate:
    //   • FINANCIER users     — platform-level; state lives on FinancierOrg
    //   • GLOBAL_ADMIN users  — platform operators; must not be lockable out
    //   • CLIENT users        — inventory access is a property right; not
    //                           gated by a commercial dispute between GA
    //                           and the tenant that runs their warehouse
    //
    //   Subject to this gate:
    //   • TENANT_ADMIN + WAREHOUSE_MANAGER at an EXTERNAL tenant whose
    //     status is SUSPENDED. Their sign-in is the commercial lever's
    //     bite: staff can't operate on behalf of the delinquent org.
    //
    // INTERNAL tenants cannot be suspended at all (guarded server-side
    // in AdminTenantsService.suspendTenant), so their staff never hit
    // this branch — the type check below is defence-in-depth.
    const isPlatformUser =
      roles.includes('FINANCIER') || roles.includes('GLOBAL_ADMIN');
    const isClient = roles.includes('CLIENT');
    const tenantIsExternalAndSuspended =
      user.tenant?.type === 'EXTERNAL' && user.tenant?.status === 'SUSPENDED';

    let tokenRoles = roles;
    if (!isPlatformUser && tenantIsExternalAndSuspended) {
      if (!isClient) {
        throw new ForbiddenException({
          code: 'TENANT_SUSPENDED',
          message:
            'Your organisation is currently suspended. Please contact your platform administrator.',
        });
      }
      // AZ-06: a client who is also staff keeps access to their own goods,
      // but not the staff roles the suspension is meant to stop.
      tokenRoles = roles.filter(
        (r) => r !== 'TENANT_ADMIN' && r !== 'WAREHOUSE_MANAGER',
      );
    }

    // A server-side session the token belongs to (AUTH-01): signing out,
    // a new password or a disabled account ends it before the token
    // expires, and so does idleness (decision D-18).
    const session = await this.sessions.start({
      userId: user.id,
      roles: tokenRoles,
      ...client,
    });
    const token = this.jwt.sign(
      {
        typ: ACCESS_TOKEN_TYP,
        sub: user.id,
        sid: session.id,
        email: user.email,
        roles: tokenRoles,
        tenantId: user.tenantId,
      },
      { expiresIn: session.expiresInSeconds },
    );
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastLoginAt: new Date() },
    });

    return {
      access_token: token,
      session: {
        expiresAt: session.expiresAt,
        idleTimeoutSeconds: session.idleTimeoutSeconds,
      },
      user: {
        id: user.id,
        email: user.email,
        roles: tokenRoles,
        tenantId: user.tenantId,
      },
    };
  }

  // ── forgot password ──────────────────────────────────────────────────────
  /**
   * Always returns a generic success. We deliberately do NOT reveal whether
   * the email is registered — preventing account enumeration. The cost is
   * a small UX wart: a typo silently does nothing. The benefit is
   * attackers can't probe for valid accounts.
   *
   * When the email IS registered we:
   *   1. Invalidate any prior unused tokens (so a leaked old link goes dead).
   *   2. Generate a fresh cryptographically random token.
   *   3. Store its SHA-256 hash (never the raw token) with a 30 min TTL.
   *   4. Email the raw token (embedded in a reset URL) via EmailService.
   */
  async forgotPassword(rawEmail: string) {
    const email = rawEmail.trim().toLowerCase();
    const user = await this.prisma.user.findUnique({
      where: { email },
      select: {
        id: true,
        email: true,
        contactEmail: true,
        firstName: true,
        status: true,
      },
    });

    if (user && user.status === 'ACTIVE') {
      // The answer stays generic even if the email can't be queued (R-05):
      // a 503 only for registered addresses would reveal which exist.
      await this.links
        .sendReset(user)
        .catch((err: Error) =>
          this.log.error(`Reset link not sent: ${err.message}`),
        );
    } else if (user && user.status !== 'ACTIVE') {
      // Don't issue a reset link to deactivated / suspended accounts, but
      // also don't tell the caller — same generic response.
      this.log.warn(
        `Password reset suppressed for non-ACTIVE user ${user.id} (status=${user.status})`,
      );
    } else {
      // No user — log only at debug to avoid leaking probe attempts in prod.
      this.log.debug(`Password reset requested for unknown email`);
    }

    return {
      success: true,
      message:
        'If an account exists for that email, a password reset link has been sent.',
    };
  }

  /**
   * A global admin sends a user a link (FLOW-09): how a tenant admin who
   * lost access gets back in. An account never signed in to gets a new
   * invite instead of a reset. Returns where it went, masked. Refuses a
   * disabled account: enable it first.
   */
  async sendPasswordResetFor(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        contactEmail: true,
        firstName: true,
        status: true,
        lastLoginAt: true,
      },
    });
    if (!user) throw new NotFoundException('User not found');
    if (user.status !== 'ACTIVE') {
      throw new BadRequestException({
        code: 'USER_INACTIVE',
        message:
          'This account is disabled. Enable it before sending a reset link.',
      });
    }
    return this.links.sendFromAdmin(user, { invitedBy: 'SecureStore' });
  }

  // ── reset password ───────────────────────────────────────────────────────
  /**
   * Consumes a reset token. Verifies it exists, isn't already used, and
   * hasn't expired. On success: updates the password, marks the token used,
   * and revokes every refresh token for the user — forcing a fresh login on
   * all devices (the security-on-password-change convention).
   */
  async resetPassword(rawToken: string, newPassword: string) {
    // The same rule as every other new password.
    assertStrongPassword(newPassword);
    const tokenHash = sha256(rawToken);
    const record = await this.prisma.passwordResetToken.findUnique({
      where: { tokenHash },
    });

    // Same error for "no such token" / "used" / "expired" — don't leak which.
    const invalid = new BadRequestException(
      'Reset link is invalid or has expired. Request a new one.',
    );
    if (!record || record.usedAt || record.expiresAt < new Date()) {
      throw invalid;
    }

    const passwordHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    const now = new Date();

    await this.prisma.$transaction(async (tx) => {
      // Spend the link conditionally, so two uses at the same moment can't
      // both set a password (B-34).
      const spent = await tx.passwordResetToken.updateMany({
        where: { id: record.id, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      if (spent.count !== 1) throw invalid;
      await tx.user.update({
        where: { id: record.userId },
        data: { password: passwordHash },
      });
      // Any other outstanding link for this user stops working too.
      await tx.passwordResetToken.updateMany({
        where: { userId: record.userId, usedAt: null },
        data: { usedAt: now },
      });
      // End every session: anyone signed in elsewhere, including whoever
      // knew the old password, has to sign in again (AUTH-01).
      await this.sessions.endAllFor([record.userId], 'PASSWORD_RESET', { tx });
    });
    this.security.notifyOwner(
      record.userId,
      'PASSWORD_CHANGED',
      'Your password was set',
      'It was set from a link we emailed. Every device signed in to your account was signed out.',
    );

    return {
      success: true,
      message:
        'Password updated. You can now sign in with your new password.',
    };
  }
}
