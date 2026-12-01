import { BadRequestException, Injectable } from '@nestjs/common';
import { PasswordTokenPurpose } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash, randomBytes } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { maskEmail } from '../email/email.types';
import { resolveDeliveryEmail } from '../email/email.recipient';
import { FRONTEND_ROUTES, frontendUrl } from '../common/frontend-url';

/** How long a link lasts. */
export const LINK_TTL_MINUTES: Record<PasswordTokenPurpose, number> = {
  RESET: 30,
  INVITE: 72 * 60,
};

export interface LinkUser {
  id: string;
  email: string;
  contactEmail: string | null;
  firstName: string;
}

/** Who set an account up, and a reference the person should keep. */
export interface InviteDetails {
  /** As the subject of a sentence: "Your warehouse manager". */
  invitedBy: string;
  reference?: { label: string; value: string };
}

/** Where a link went, masked, and when it stops working. */
export interface SentLink {
  sentTo: string;
  expiresAt: Date;
}

/**
 * Links that set a password (SEC-09): an invite for an account someone else
 * created, and the "forgot password" reset. Nobody but the account's owner
 * ever sees a password: there are no temporary ones.
 *
 * - A link is a random token, stored as its SHA-256; the raw token is only
 *   in the email. POST /auth/reset-password spends either kind.
 * - Only the newest link of a user works; the older ones end once a new one
 *   is sent. If the email can't be sent, the new link is dropped and the
 *   older one keeps working (R-05).
 */
@Injectable()
export class PasswordLinksService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly email: EmailService,
  ) {}

  /**
   * The password to store for an account someone else creates: the hash
   * of a random secret nobody keeps, so the account can't be signed in to
   * until its owner sets a password through the invite.
   */
  unknowablePasswordHash(): Promise<string> {
    return bcrypt.hash(randomBytes(32).toString('base64url'), 10);
  }

  /**
   * Emails an invite to set a first password. It needs the person's own
   * address (`contactEmail`): the sign-in alias doesn't receive mail.
   */
  async sendInvite(user: LinkUser, details: InviteDetails): Promise<SentLink> {
    if (!user.contactEmail?.trim()) {
      throw new BadRequestException({
        code: 'CONTACT_EMAIL_REQUIRED',
        message:
          'This account has no contact email, so a link to set its password cannot be sent. Add one first.',
      });
    }
    return this.send(user, 'INVITE', (to, url, expiresAt) =>
      this.email
        .sendAccountInviteEmail({
          to,
          firstName: user.firstName,
          invitedBy: details.invitedBy,
          loginEmail: user.email,
          setPasswordUrl: url,
          expiresInHours: LINK_TTL_MINUTES.INVITE / 60,
          reference: details.reference,
          signInUrl: frontendUrl(FRONTEND_ROUTES.signIn),
        })
        .then(() => expiresAt),
    );
  }

  /** Emails a link to reset a forgotten password. */
  sendReset(user: LinkUser): Promise<SentLink> {
    return this.send(user, 'RESET', (to, url, expiresAt) =>
      this.email
        .sendPasswordResetEmail({
          to,
          firstName: user.firstName,
          resetUrl: url,
          expiresInMinutes: LINK_TTL_MINUTES.RESET,
        })
        .then(() => expiresAt),
    );
  }

  /**
   * An admin sends a user a link: an invite while the account has never
   * been signed in to, else a reset.
   */
  async sendFromAdmin(
    user: LinkUser & { lastLoginAt: Date | null },
    details: InviteDetails,
  ): Promise<SentLink & { purpose: PasswordTokenPurpose }> {
    if (user.lastLoginAt) {
      return { ...(await this.sendReset(user)), purpose: 'RESET' };
    }
    return { ...(await this.sendInvite(user, details)), purpose: 'INVITE' };
  }

  private async send(
    user: LinkUser,
    purpose: PasswordTokenPurpose,
    deliver: (to: string, url: string, expiresAt: Date) => Promise<Date>,
  ): Promise<SentLink> {
    const raw = randomBytes(32).toString('base64url');
    const expiresAt = new Date(
      Date.now() + LINK_TTL_MINUTES[purpose] * 60 * 1000,
    );
    const issued = await this.prisma.passwordResetToken.create({
      data: { userId: user.id, tokenHash: sha256(raw), purpose, expiresAt },
    });
    const to = resolveDeliveryEmail(user);
    const url = `${frontendUrl(FRONTEND_ROUTES.resetPassword)}?token=${encodeURIComponent(raw)}${purpose === 'INVITE' ? '&invite=1' : ''}`;
    try {
      await deliver(to, url, expiresAt);
    } catch (err) {
      await this.prisma.passwordResetToken
        .delete({ where: { id: issued.id } })
        .catch(() => undefined);
      throw err;
    }
    await this.prisma.passwordResetToken.updateMany({
      where: {
        userId: user.id,
        usedAt: null,
        expiresAt: { gt: new Date() },
        id: { not: issued.id },
      },
      data: { usedAt: new Date() },
    });
    return { sentTo: maskEmail(to), expiresAt };
  }
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
