import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { createHash, randomInt } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { EmailService } from '../email/email.service';
import { resolveDeliveryEmail } from '../email/email.recipient';
import {
  NotificationType,
  Prisma,
  TransactionOtpPurpose,
} from '@prisma/client';
import { NotificationsService } from '../notifications/notifications.service';
import { SmsService } from '../sms/sms.service';
import { maskPhone, nigerianE164 } from '../sms/phone';

// ── Knobs (kept here so they live in one place) ──────────────────────────
const PIN_LENGTH = 4; // 4-digit numeric PIN — matches the FE input
const OTP_LENGTH = 6; // 6-digit numeric OTP — industry standard
export const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5; // wrong submissions per code before it's burned
export const PIN_MAX_ATTEMPTS = 5; // wrong PINs in a row before the PIN locks
const PIN_LOCK_MINUTES = 15;

/**
 * How long the nth lock in a row lasts (B-9): 15 minutes, then an hour,
 * then a day each time, until a right PIN resets the count. Someone with
 * the desk password can't keep guessing a manager's PIN all day.
 */
export function pinLockMinutes(locksInARow: number): number {
  if (locksInARow <= 1) return PIN_LOCK_MINUTES;
  if (locksInARow === 2) return 60;
  return 24 * 60;
}
const BCRYPT_ROUNDS = 10;

// Purposes that always need an OTP, whatever the user's 2FA setting.
const ALWAYS_REQUIRE_OTP: TransactionOtpPurpose[] = [
  'CHANGE_PASSWORD',
  'PLEDGE_ACCEPT',
  'RELEASE_APPROVE',
];
// What a manager does for a depositor always needs the depositor's code,
// tied to the receipt (AZ-08, decision D-2).
export const ON_BEHALF_OTP: TransactionOtpPurpose[] = [
  'WITHDRAWAL',
  'TRADE',
  'LOAN',
];

/** A code that checked out, to be spent with SecurityService.spendOtp. */
export interface OtpProof {
  otpId: string;
}

export interface VerifyOtpArgs {
  userId: string;
  code: string;
  purpose: TransactionOtpPurpose;
  /** The request being approved. A code tied to another one is refused. */
  resourceId?: string;
  /** Refuse a code that wasn't tied to `resourceId` when requested. */
  requireResource?: boolean;
}

// Stable machine-readable error codes the FE can branch on. The string values
// are part of the public API — don't rename without coordinating with the FE.
// Attached as `code` on the response body via the global exception filter.
export const SEC_ERR = {
  // PIN errors
  PIN_FORMAT_INVALID: 'PIN_FORMAT_INVALID',
  PIN_NOT_SET: 'PIN_NOT_SET',
  PIN_ALREADY_SET: 'PIN_ALREADY_SET',
  PIN_INCORRECT: 'PIN_INCORRECT',
  PIN_REUSED: 'PIN_REUSED',
  PIN_LOCKED_BY_2FA: 'PIN_LOCKED_BY_2FA',
  PIN_REQUIRED: 'PIN_REQUIRED',
  PIN_LOCKED: 'PIN_LOCKED',
  // OTP errors
  OTP_FORMAT_INVALID: 'OTP_FORMAT_INVALID',
  OTP_INVALID: 'OTP_INVALID',
  OTP_EXPIRED: 'OTP_EXPIRED',
  OTP_EXHAUSTED: 'OTP_EXHAUSTED',
  OTP_REQUIRED: 'OTP_REQUIRED',
  // Password gate
  PASSWORD_REQUIRED: 'PASSWORD_REQUIRED',
  PASSWORD_INCORRECT: 'PASSWORD_INCORRECT',
} as const;

@Injectable()
export class SecurityService {
  private readonly log = new Logger(SecurityService.name);

  constructor(
    private prisma: PrismaService,
    private email: EmailService,
    private notifications: NotificationsService,
    private sms: SmsService,
  ) {}

  /**
   * Tells an account's owner, in the app and by email, that something
   * about its security changed (B-15). Never fails the change itself.
   */
  notifyOwner(
    userId: string,
    type: NotificationType,
    title: string,
    body?: string,
    opts: { emailAlsoTo?: string[] } = {},
  ): void {
    void (async () => {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
        select: { tenantId: true },
      });
      if (!user) return;
      await this.notifications.notifyUser(userId, {
        tenantId: user.tenantId,
        type,
        title,
        body,
        emailAlsoTo: opts.emailAlsoTo,
      });
    })().catch((err: Error) =>
      this.log.warn(`Security notice ${type} not sent: ${err.message}`),
    );
  }

  // ══════════════════════════════════════════════════════════════════════
  // TRANSACTION PIN — set / change / clear
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Set a transaction PIN for the first time. We require the current
   * account password so a stolen JWT alone can't silently establish a PIN
   * the legitimate user doesn't know.
   */
  async setTransactionPin(args: {
    userId: string;
    password: string;
    pin: string;
  }) {
    this.assertPinFormat(args.pin);
    const user = await this.loadUserOrThrow(args.userId);
    await this.assertPasswordCorrect(user, args.password);
    if (user.transactionPinHash) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_ALREADY_SET,
        message:
          'A transaction PIN is already set. Use the change-PIN flow instead.',
      });
    }
    const hash = await bcrypt.hash(args.pin, BCRYPT_ROUNDS);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        transactionPinHash: hash,
        transactionPinUpdatedAt: new Date(),
      },
    });
    this.notifyOwner(
      args.userId,
      'TRANSACTION_PIN_CHANGED',
      'A transaction PIN was set on your account',
    );
    return { success: true, message: 'Transaction PIN set.' };
  }

  /**
   * Change PIN — requires current PIN + password (defence in depth: if
   * either is wrong, the change is rejected, and a hijacker needs both
   * pieces of knowledge to rotate the PIN).
   */
  async changeTransactionPin(args: {
    userId: string;
    password: string;
    currentPin: string;
    newPin: string;
  }) {
    this.assertPinFormat(args.newPin);
    const user = await this.loadUserOrThrow(args.userId);
    if (!user.transactionPinHash) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_NOT_SET,
        message: 'No transaction PIN is set yet. Use the set-PIN flow first.',
      });
    }
    await this.assertPasswordCorrect(user, args.password);
    await this.checkPin(
      user.id,
      user.transactionPinHash,
      args.currentPin,
      'Current PIN is incorrect.',
    );
    if (args.currentPin === args.newPin) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_REUSED,
        message: 'New PIN must differ from the current PIN.',
      });
    }
    const hash = await bcrypt.hash(args.newPin, BCRYPT_ROUNDS);
    await this.prisma.user.update({
      where: { id: user.id },
      data: {
        transactionPinHash: hash,
        transactionPinUpdatedAt: new Date(),
      },
    });
    this.notifyOwner(
      args.userId,
      'TRANSACTION_PIN_CHANGED',
      'Your transaction PIN was changed',
    );
    return { success: true, message: 'Transaction PIN updated.' };
  }

  /**
   * Clear the PIN. Blocked while 2FA is on — the PIN is a precondition of
   * 2FA, so removing it would orphan the toggle.
   */
  async clearTransactionPin(args: { userId: string; password: string }) {
    const user = await this.loadUserOrThrow(args.userId);
    await this.assertPasswordCorrect(user, args.password);
    if (!user.transactionPinHash) {
      return { success: true, message: 'No transaction PIN to clear.' };
    }
    if (user.twoFactorEnabled) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_LOCKED_BY_2FA,
        message:
          'Disable two-factor authentication before clearing your PIN.',
      });
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { transactionPinHash: null, transactionPinUpdatedAt: null },
    });
    this.notifyOwner(
      args.userId,
      'TRANSACTION_PIN_CHANGED',
      'Your transaction PIN was removed',
    );
    return { success: true, message: 'Transaction PIN cleared.' };
  }

  // ══════════════════════════════════════════════════════════════════════
  // TWO-FACTOR AUTH — enable / disable
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Turn 2FA on. Requires a PIN to already be set (so transactions stay
   * verifiable end-to-end) and the user's current password (to gate the
   * change behind a fresh credential check).
   */
  async enableTwoFactor(args: { userId: string; password: string }) {
    const user = await this.loadUserOrThrow(args.userId);
    await this.assertPasswordCorrect(user, args.password);
    if (!user.transactionPinHash) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_NOT_SET,
        message:
          'Set a transaction PIN before enabling two-factor authentication.',
      });
    }
    if (user.twoFactorEnabled) {
      return {
        success: true,
        message: 'Two-factor authentication is already enabled.',
        twoFactorEnabled: true,
      };
    }
    await this.prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: true, twoFactorEnabledAt: new Date() },
    });
    this.notifyOwner(
      user.id,
      'TWO_FACTOR_CHANGED',
      'Two-factor authentication was turned on',
    );
    return {
      success: true,
      message:
        'Two-factor authentication enabled. Each transaction will now require an OTP.',
      twoFactorEnabled: true,
    };
  }

  /**
   * Disable 2FA. Requires password AND a fresh DISABLE_2FA OTP — so a
   * stolen JWT alone can't quietly turn the protection off. The disable
   * OTP is requested separately via requestTransactionOtp(purpose=DISABLE_2FA).
   */
  async disableTwoFactor(args: {
    userId: string;
    password: string;
    otp: string;
  }) {
    const user = await this.loadUserOrThrow(args.userId);
    await this.assertPasswordCorrect(user, args.password);
    if (!user.twoFactorEnabled) {
      return {
        success: true,
        message: 'Two-factor authentication is already disabled.',
        twoFactorEnabled: false,
      };
    }
    await this.consumeOtp({
      userId: user.id,
      code: args.otp,
      purpose: 'DISABLE_2FA',
    });
    await this.prisma.user.update({
      where: { id: user.id },
      data: { twoFactorEnabled: false, twoFactorEnabledAt: null },
    });
    this.notifyOwner(
      user.id,
      'TWO_FACTOR_CHANGED',
      'Two-factor authentication was turned off',
    );
    return {
      success: true,
      message: 'Two-factor authentication disabled.',
      twoFactorEnabled: false,
    };
  }

  // ══════════════════════════════════════════════════════════════════════
  // OTP — request + consume
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Issue a fresh OTP for the given user + purpose, and deliver it via
   * email. Any previous unused OTP for the same (user, purpose) is voided
   * so only the newest code is acceptable. Always returns success without
   * leaking whether the user has 2FA on — same anti-enumeration stance
   * we use for password reset.
   *
   * `resourceId` ties the code to the one thing it approves (AZ-09): the
   * receipt of a withdrawal or trade, the pledge being accepted, the release
   * request being approved. `detail` is a line for the email saying what
   * the code approves, so the person reading it knows what they consent to.
   */
  async requestTransactionOtp(args: {
    userId: string;
    purpose: TransactionOtpPurpose;
    // For staff-on-behalf flows: who is initiating the request, so the OTP
    // record can be audited. Not used for delivery — the email always goes
    // to the user the OTP is *for*.
    requestedByUserId?: string;
    resourceId?: string;
    detail?: string;
  }) {
    const user = await this.loadUserOrThrow(args.userId);

    // Purposes that ALWAYS require an OTP regardless of the user's 2FA
    // preference. These are step-up gates for security-critical identity
    // actions (password rotation, future email/phone change, …) — the OTP
    // is the proof-of-mailbox-control that stops a session-thief or a WM
    // on a shared kiosk from quietly mutating the account.
    // PLEDGE_ACCEPT + RELEASE_APPROVE are financier-side step-up gates on
    // collateral commitments (§5 of the financier spec). We always send
    // the OTP for these, regardless of the financier user's own 2FA
    // toggle — accepting a pledge commits their bank's balance sheet
    // against real inventory, and that's too load-bearing to be
    // shortcut-able by turning off 2FA in Settings.
    // A manager acting for a depositor always needs the depositor's code
    // (AZ-08, decision D-2), whatever the depositor's 2FA setting.
    const alwaysSend =
      ALWAYS_REQUIRE_OTP.includes(args.purpose) ||
      (!!args.requestedByUserId && ON_BEHALF_OTP.includes(args.purpose));

    // For all OTHER purposes, 2FA-off means no OTP makes sense:
    //   - WITHDRAWAL/LOAN/TRADE: transaction gate is skipped at submit time
    //   - DISABLE_2FA: there's nothing to disable
    // Return a generic success either way so a probing caller can't infer
    // whether the target user has 2FA on. `expiresInSeconds: 0` signals
    // "nothing was sent" without ever lying about why.
    if (!user.twoFactorEnabled && !alwaysSend) {
      return {
        success: true,
        message:
          'If two-factor authentication is enabled for this account, an OTP has been sent.',
        expiresInSeconds: 0,
        deliveredTo: null,
        channel: null,
      };
    }

    const code = this.generateNumericCode(OTP_LENGTH);
    const codeHash = this.sha256(code);
    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

    const issued = await this.prisma.transactionOtp.create({
      data: {
        userId: user.id,
        purpose: args.purpose,
        resourceId: args.resourceId ?? null,
        codeHash,
        expiresAt,
      },
    });

    // Delivery destination follows the system-wide rule: prefer the user's
    // real contactEmail; fall back to the @securestore.com login alias only
    // for legacy users with no contact on file (the helper logs a warning
    // in that case so we notice). See email/email.recipient.ts.
    const deliveryEmail = resolveDeliveryEmail(user);

    try {
      await this.email.sendTransactionOtpEmail({
        to: deliveryEmail,
        firstName: user.firstName,
        code,
        purpose: args.purpose,
        expiresInMinutes: OTP_TTL_MINUTES,
        detail: args.detail,
      });
    } catch (err) {
      // The new code never left: drop it, so the user's earlier code (if
      // any) still works (R-05).
      await this.prisma.transactionOtp
        .delete({ where: { id: issued.id } })
        .catch(() => undefined);
      throw err;
    }

    // Depositors get it by text too (decision D-19), when SMS is on and
    // they have a Nigerian mobile number. A failed text is logged; the email
    // still carries the code.
    const smsTo = await this.smsTo(user.id, user.phoneNumber);
    if (smsTo) {
      await this.sms.send(
        smsTo,
        `SecureStore code: ${code}. It expires in ${OTP_TTL_MINUTES} minutes.${args.detail ? ` It approves ${args.detail}.` : ''} Never share it except to approve this.`,
      );
    }

    // Sent: from now on only the newest code for this purpose is valid.
    await this.prisma.transactionOtp.updateMany({
      where: {
        userId: user.id,
        purpose: args.purpose,
        usedAt: null,
        expiresAt: { gt: new Date() },
        id: { not: issued.id },
      },
      data: { usedAt: new Date() },
    });

    return {
      success: true,
      message:
        'If two-factor authentication is enabled for this account, an OTP has been sent.',
      expiresInSeconds: OTP_TTL_MINUTES * 60,
      // Masked address — lets the FE render "Code sent to m***@example.com
      // · expires in 10:00" with a live countdown, without ever leaking the
      // full address back over the wire. Masks whatever we ACTUALLY sent
      // to, so the inbox the user is checking matches the hint.
      deliveredTo: this.maskEmail(deliveryEmail),
      channel: 'email' as const,
      // The number the code was also texted to, masked; null if it wasn't.
      smsTo: smsTo ? maskPhone(smsTo) : null,
    };
  }

  /** A depositor's number for codes by text, when SMS is on (D-19). */
  private async smsTo(
    userId: string,
    phoneNumber: string | null,
  ): Promise<string | null> {
    const e164 = nigerianE164(phoneNumber);
    if (!e164 || !this.sms.enabled) return null;
    const client = await this.prisma.userRole.findFirst({
      where: { userId, role: { name: 'CLIENT' } },
      select: { userId: true },
    });
    return client ? e164 : null;
  }

  /**
   * Verify and burn an OTP in one step. For flows that write inside a
   * transaction, use verifyOtp before it and spendOtp inside it instead, so
   * a request that fails leaves the code usable.
   *
   * Public for cross-service OTP verification — the password-change flow in
   * MeService / UsersService calls this to gate the rotation.
   */
  async consumeOtp(args: VerifyOtpArgs): Promise<void> {
    await this.spendOtp(await this.verifyOtp(args));
  }

  /**
   * Check an OTP without spending it. Distinct error codes (security-vs-UX
   * trade-off favours UX here — the caller is already authenticated, the
   * OTP system is per-(user, purpose), so distinguishing failure modes
   * doesn't expose useful enumeration to an attacker but materially helps
   * the legitimate user understand what to do next):
   *
   *   OTP_FORMAT_INVALID — wrong length / non-numeric, rejected before lookup
   *   OTP_EXPIRED        — no live code for (user, purpose[, resource]) OR
   *                        past the TTL (folded together: same FE action,
   *                        "request new")
   *   OTP_INVALID        — wrong code submitted. Response carries
   *                        `attemptsRemaining` so the FE can show "3 left".
   *   OTP_EXHAUSTED      — 5 submissions used up; code burned.
   *
   * Every check takes one of the code's 5 attempts before comparing (AZ-09),
   * so parallel guesses can't get past the cap, and a correct guess can't
   * slip in after it.
   */
  async verifyOtp(args: VerifyOtpArgs): Promise<OtpProof> {
    if (
      !args.code ||
      !/^\d+$/.test(args.code) ||
      args.code.length !== OTP_LENGTH
    ) {
      throw new BadRequestException({
        code: SEC_ERR.OTP_FORMAT_INVALID,
        message: `OTP must be exactly ${OTP_LENGTH} digits (0-9).`,
      });
    }
    // Newest unused code for this (user, purpose). A code tied to another
    // request doesn't count; with `requireResource`, neither does an untied
    // one.
    const otp = await this.prisma.transactionOtp.findFirst({
      where: {
        userId: args.userId,
        purpose: args.purpose,
        usedAt: null,
        ...(args.resourceId === undefined
          ? {}
          : args.requireResource
            ? { resourceId: args.resourceId }
            : { OR: [{ resourceId: args.resourceId }, { resourceId: null }] }),
      },
      orderBy: { createdAt: 'desc' },
      // codeHash is omitted globally; verifying it is this method's job.
      omit: { codeHash: false },
    });
    if (!otp || otp.expiresAt < new Date()) {
      throw new BadRequestException({
        code: SEC_ERR.OTP_EXPIRED,
        message:
          args.resourceId === undefined
            ? 'No active OTP found, or it has expired. Request a new code.'
            : 'No active OTP for this request: it has expired, or it was asked for another request (another receipt, quantity or price). Request a new code.',
      });
    }
    const reserved = await this.prisma.transactionOtp.updateMany({
      where: { id: otp.id, usedAt: null, attempts: { lt: OTP_MAX_ATTEMPTS } },
      data: { attempts: { increment: 1 } },
    });
    if (reserved.count === 0) throw await this.otpUsedUp(otp.id);
    if (this.sha256(args.code) === otp.codeHash) return { otpId: otp.id };

    const { attempts } = await this.prisma.transactionOtp.findUniqueOrThrow({
      where: { id: otp.id },
      select: { attempts: true },
    });
    if (attempts >= OTP_MAX_ATTEMPTS) {
      // Burn the code if too many wrong tries — force a fresh request
      // rather than letting a bot keep guessing.
      await this.prisma.transactionOtp.updateMany({
        where: { id: otp.id, usedAt: null },
        data: { usedAt: new Date() },
      });
      throw new BadRequestException({
        code: SEC_ERR.OTP_EXHAUSTED,
        message:
          'Too many incorrect attempts. This code has been disabled — request a new one.',
      });
    }
    const attemptsRemaining = OTP_MAX_ATTEMPTS - attempts;
    throw new BadRequestException({
      code: SEC_ERR.OTP_INVALID,
      message: `Incorrect OTP. ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} remaining before this code is disabled.`,
      attemptsRemaining,
    });
  }

  /**
   * Spend a verified OTP. Pass the business transaction as `tx`, so the
   * code is used only if the business change commits. A code can be spent
   * once: a second request racing with the same code is refused.
   */
  async spendOtp(
    proof: OtpProof | null,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    if (!proof) return;
    const args = {
      where: { id: proof.otpId, usedAt: null },
      data: { usedAt: new Date() },
    };
    const spent = tx
      ? await tx.transactionOtp.updateMany(args)
      : await this.prisma.transactionOtp.updateMany(args);
    if (spent.count === 0) {
      throw new BadRequestException({
        code: SEC_ERR.OTP_EXPIRED,
        message: 'This code has already been used. Request a new code.',
      });
    }
  }

  private async otpUsedUp(otpId: string) {
    const row = await this.prisma.transactionOtp.findUnique({
      where: { id: otpId },
      select: { usedAt: true },
    });
    return row?.usedAt
      ? new BadRequestException({
          code: SEC_ERR.OTP_EXPIRED,
          message: 'This code has already been used. Request a new code.',
        })
      : new BadRequestException({
          code: SEC_ERR.OTP_EXHAUSTED,
          message:
            'Too many incorrect attempts. This code has been disabled — request a new one.',
        });
  }

  // ══════════════════════════════════════════════════════════════════════
  // TRANSACTION GATE — called from withdrawals/loans/trades/pledges
  // ══════════════════════════════════════════════════════════════════════

  /**
   * The PIN and OTP check for a withdrawal, loan, trade or pledge. The
   * `userId` is whose security posture we evaluate — for an on-behalf
   * action, that's the CLIENT, not the WM who's clicking.
   *
   *   WM on-behalf               → always an OTP sent to the client and tied
   *                                to `resourceId` (AZ-08, decision D-2);
   *                                no PIN (the WM doesn't have it)
   *   2FA OFF, client-initiated  → no checks
   *   2FA ON, client-initiated   → the user's PIN + an OTP
   *
   * Returns the verified OTP, for the caller to spend inside its business
   * transaction with spendOtp (AZ-09): run it after the request's own
   * checks, so a request that fails them leaves the code usable.
   */
  async verifyTransactionAuth(args: {
    userId: string;
    purpose: TransactionOtpPurpose;
    pin?: string;
    otp?: string;
    isOnBehalf?: boolean;
    /** The receipt the action is on. */
    resourceId?: string;
  }): Promise<OtpProof | null> {
    const user = await this.prisma.user.findUnique({
      where: { id: args.userId },
      select: { transactionPinHash: true, twoFactorEnabled: true },
    });
    if (!user) throw new NotFoundException('User not found');
    const depositorMustConfirm =
      !!args.isOnBehalf && ON_BEHALF_OTP.includes(args.purpose);
    if (!user.twoFactorEnabled && !depositorMustConfirm) return null;

    // Client-initiated path requires the PIN.
    if (!args.isOnBehalf) {
      if (!user.transactionPinHash) {
        throw new BadRequestException({
          code: SEC_ERR.PIN_NOT_SET,
          message:
            'A transaction PIN is required but not set on this account.',
        });
      }
      if (!args.pin) {
        throw new BadRequestException({
          code: SEC_ERR.PIN_REQUIRED,
          message: 'Transaction PIN is required to complete this action.',
        });
      }
      await this.checkPin(
        args.userId,
        user.transactionPinHash,
        args.pin,
        'Incorrect transaction PIN.',
      );
    }

    // Both paths require an OTP.
    if (!args.otp) {
      throw new BadRequestException({
        code: SEC_ERR.OTP_REQUIRED,
        message: depositorMustConfirm
          ? "The client's one-time code is required: request one for this receipt and ask the client to read it out."
          : 'Transaction OTP is required to complete this action.',
      });
    }
    return this.verifyOtp({
      userId: args.userId,
      code: args.otp,
      purpose: args.purpose,
      resourceId: args.resourceId,
      requireResource: depositorMustConfirm,
    });
  }

  /** verifyTransactionAuth and spend the code at once. */
  async assertTransactionAuth(
    args: Parameters<SecurityService['verifyTransactionAuth']>[0],
  ): Promise<void> {
    await this.spendOtp(await this.verifyTransactionAuth(args));
  }
  /**
   * A manager's PIN at the warehouse desk sign-in (AZ-05, decision D-12):
   * the same transaction PIN they set in Settings, with the same lockout.
   */
  async verifyPersonalPin(userId: string, pin?: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { transactionPinHash: true },
    });
    if (!user) throw new NotFoundException('User not found');
    if (!user.transactionPinHash) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_NOT_SET,
        message:
          'Set your PIN first: sign in with your own account and set it in Settings.',
      });
    }
    if (!pin) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_REQUIRED,
        message: 'Your PIN is required.',
      });
    }
    this.assertPinFormat(pin);
    await this.checkPin(userId, user.transactionPinHash, pin, 'Incorrect PIN.');
  }

  // ══════════════════════════════════════════════════════════════════════
  // helpers
  // ══════════════════════════════════════════════════════════════════════

  /**
   * Compare a PIN, counting wrong ones: after PIN_MAX_ATTEMPTS in a row the
   * PIN locks, for longer each time in a row (pinLockMinutes; AZ-05, B-9). Each
   * check takes an attempt before comparing, so parallel guesses can't get
   * past the limit. 403, not 401: the FE treats any 401 outside /auth/* as
   * an expired session and signs the user out.
   */
  private async checkPin(
    userId: string,
    pinHash: string,
    pin: string,
    wrongMessage: string,
  ): Promise<void> {
    const now = new Date();
    const reserved = await this.prisma.user.updateMany({
      where: {
        id: userId,
        pinFailedAttempts: { lt: PIN_MAX_ATTEMPTS },
        OR: [{ pinLockedUntil: null }, { pinLockedUntil: { lte: now } }],
      },
      data: { pinFailedAttempts: { increment: 1 } },
    });
    if (reserved.count === 0) throw await this.pinLocked(userId);
    if (await bcrypt.compare(pin, pinHash)) {
      await this.prisma.user.update({
        where: { id: userId },
        data: { pinFailedAttempts: 0, pinLockedUntil: null, pinLockCount: 0 },
      });
      return;
    }
    const { pinFailedAttempts, pinLockCount } =
      await this.prisma.user.findUniqueOrThrow({
        where: { id: userId },
        select: { pinFailedAttempts: true, pinLockCount: true },
      });
    if (pinFailedAttempts >= PIN_MAX_ATTEMPTS) {
      throw this.pinLockedError(await this.lockPin(userId, pinLockCount));
    }
    const attemptsRemaining = PIN_MAX_ATTEMPTS - pinFailedAttempts;
    throw new ForbiddenException({
      code: SEC_ERR.PIN_INCORRECT,
      message: `${wrongMessage} ${attemptsRemaining} attempt${attemptsRemaining === 1 ? '' : 's'} left before the PIN locks for ${durationText(pinLockMinutes(pinLockCount + 1))}.`,
      attemptsRemaining,
    });
  }

  /**
   * Locks the PIN for longer each time in a row (B-9), and tells the owner.
   * Returns when it unlocks.
   */
  private async lockPin(userId: string, locksSoFar: number): Promise<Date> {
    const minutes = pinLockMinutes(locksSoFar + 1);
    const until = new Date(Date.now() + minutes * 60_000);
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        pinFailedAttempts: 0,
        pinLockedUntil: until,
        pinLockCount: { increment: 1 },
      },
    });
    this.notifyOwner(
      userId,
      'TRANSACTION_PIN_LOCKED',
      'Your transaction PIN was locked',
      `After ${PIN_MAX_ATTEMPTS} wrong tries in a row it stays locked for ${durationText(minutes)}.`,
    );
    return until;
  }

  /** The error for a locked PIN, locking it now if the count ran out. */
  private async pinLocked(userId: string) {
    const now = new Date();
    const row = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { pinLockedUntil: true, pinLockCount: true },
    });
    if (row?.pinLockedUntil && row.pinLockedUntil > now) {
      return this.pinLockedError(row.pinLockedUntil);
    }
    // Out of attempts but not locked: a parallel check is about to lock it,
    // or its lock was never written. Lock it here, so the count can't stay
    // stuck at the limit.
    const locksSoFar = row?.pinLockCount ?? 0;
    const until = new Date(
      now.getTime() + pinLockMinutes(locksSoFar + 1) * 60_000,
    );
    await this.prisma.user.updateMany({
      where: {
        id: userId,
        pinFailedAttempts: { gte: PIN_MAX_ATTEMPTS },
        OR: [{ pinLockedUntil: null }, { pinLockedUntil: { lte: now } }],
      },
      data: {
        pinFailedAttempts: 0,
        pinLockedUntil: until,
        pinLockCount: { increment: 1 },
      },
    });
    return this.pinLockedError(until);
  }

  private pinLockedError(until: Date) {
    const retryAfterSeconds = Math.max(
      1,
      Math.ceil((until.getTime() - Date.now()) / 1000),
    );
    const minutes = Math.ceil(retryAfterSeconds / 60);
    return new HttpException(
      {
        code: SEC_ERR.PIN_LOCKED,
        message: `Too many wrong PINs. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
        retryAfterSeconds,
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  private async loadUserOrThrow(userId: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      // Both hashes are omitted globally (PrismaService). This service
      // verifies them, so it opts back in; neither ever leaves the service.
      omit: { password: false, transactionPinHash: false },
    });
    if (!user) throw new NotFoundException('User not found');
    return user;
  }

  private async assertPasswordCorrect(
    user: { password: string },
    password: string,
  ) {
    if (!password) {
      throw new BadRequestException({
        code: SEC_ERR.PASSWORD_REQUIRED,
        message: 'Current account password is required.',
      });
    }
    const ok = await bcrypt.compare(password, user.password);
    if (!ok) {
      throw new ForbiddenException({
        code: SEC_ERR.PASSWORD_INCORRECT,
        message: 'Account password is incorrect.',
      });
    }
  }

  private assertPinFormat(pin: string) {
    if (!pin || pin.length !== PIN_LENGTH || !/^\d{4}$/.test(pin)) {
      throw new BadRequestException({
        code: SEC_ERR.PIN_FORMAT_INVALID,
        message: `PIN must be exactly ${PIN_LENGTH} digits (0-9).`,
      });
    }
  }

  private generateNumericCode(length: number): string {
    // `randomInt` is cryptographically strong; zero-pad to keep length stable.
    const max = 10 ** length;
    return String(randomInt(0, max)).padStart(length, '0');
  }

  private sha256(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /**
   * Mask an email for display: keep the first letter of the local part,
   * three asterisks, then the unchanged domain. Matches the FE's expected
   * "m***@example.com" pattern.
   */
  private maskEmail(email: string): string {
    const at = email.indexOf('@');
    if (at < 1) return '***';
    const local = email.slice(0, at);
    const domain = email.slice(at);
    return `${local[0]}***${domain}`;
  }
}

/** "15 minutes", "1 hour", "24 hours". */
function durationText(minutes: number): string {
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`;
  const hours = minutes / 60;
  return `${hours} hour${hours === 1 ? '' : 's'}`;
}
