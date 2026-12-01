import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import { Queue } from 'bullmq';
import {
  EMAIL_QUEUE_NAME,
  EmailDelivery,
  EmailJobName,
  EmailJobPayload,
  maskEmail,
} from './email.types';
import {
  renderPasswordResetEmail,
  renderNoticeEmail,
  renderTransactionOtpEmail,
  renderTestEmail,
  renderAccountInviteEmail,
} from './templates';

/**
 * Outbound email transport — producer side.
 *
 * Every public method on this service is a thin renderer that:
 *   1. Builds { subject, text, html } via templates.ts
 *   2. Enqueues an EmailJobPayload on the BullMQ `email` queue
 *
 * The actual SMTP work happens in the EmailProcessor worker so the caller
 * (e.g. AuthService.forgotPassword) never blocks waiting on Gmail /
 * Resend / etc.
 *
 * To swap providers, see EmailProcessor — this file is provider-agnostic
 * and stays the same regardless of who delivers the mail.
 */
/**
 * Retries per kind of email (R-06). Backoff doubles from `delay`, so the
 * last attempt is roughly `delay × 2^(attempts − 1)` after the first.
 */
const DELIVERY: Record<
  EmailDelivery,
  { attempts: number; backoff: { type: 'exponential'; delay: number } }
> = {
  // A code lasts 10 minutes: retry for about a minute.
  code: { attempts: 6, backoff: { type: 'exponential', delay: 2_000 } },
  // A reset or set-password link: about 10 minutes.
  link: { attempts: 8, backoff: { type: 'exponential', delay: 5_000 } },
  // A welcome or notice: about an hour and a half.
  notice: { attempts: 10, backoff: { type: 'exponential', delay: 10_000 } },
};

/** How long a request waits to hand an email to the queue. */
const ENQUEUE_TIMEOUT_MS = 3_000;

@Injectable()
export class EmailService {
  private readonly log = new Logger(EmailService.name);

  constructor(
    @InjectQueue(EMAIL_QUEUE_NAME) private readonly queue: Queue,
  ) {}

  /**
   * Deliver a 2FA transaction OTP. Subject + body include the purpose so a
   * client receiving multiple codes (e.g. a withdrawal and a loan in flight
   * back-to-back) can tell which is which. The raw code is in the body —
   * never in subject lines, never logged anywhere except this service.
   */
  async sendTransactionOtpEmail(args: {
    to: string;
    firstName?: string | null;
    code: string;
    purpose: string;
    expiresInMinutes: number;
    /** What the code approves, when it was requested for one thing. */
    detail?: string;
  }): Promise<void> {
    const { subject, text, html } = renderTransactionOtpEmail({
      firstName: args.firstName,
      code: args.code,
      purpose: args.purpose,
      expiresInMinutes: args.expiresInMinutes,
      detail: args.detail,
    });
    await this.send({ to: args.to, subject, text, html }, 'code');
  }

  /**
   * The first email of an account someone else created: its sign-in email
   * and a link to set a password (SEC-09). It never carries a password.
   */
  async sendAccountInviteEmail(
    args: { to: string } & Parameters<typeof renderAccountInviteEmail>[0],
  ): Promise<void> {
    const { to, ...content } = args;
    const { subject, text, html } = renderAccountInviteEmail(content);
    await this.send({ to, subject, text, html }, 'link');
  }

  /** A notice: what happened, and when (S-5, B-15). */
  async sendNoticeEmail(
    args: { to: string } & Parameters<typeof renderNoticeEmail>[0],
  ): Promise<void> {
    const { to, ...content } = args;
    const { subject, text, html } = renderNoticeEmail(content);
    await this.send({ to, subject, text, html }, 'notice');
  }

  async sendPasswordResetEmail(args: {
    to: string;
    firstName?: string | null;
    resetUrl: string;
    expiresInMinutes: number;
  }): Promise<void> {
    const { subject, text, html } = renderPasswordResetEmail({
      firstName: args.firstName,
      resetUrl: args.resetUrl,
      expiresInMinutes: args.expiresInMinutes,
    });
    await this.send({ to: args.to, subject, text, html }, 'link');
  }

  /**
   * Enqueue a pre-rendered transactional email for delivery. The SMTP work
   * happens in the EmailProcessor worker; the caller never waits for the
   * mail server, only for Redis to take the job.
   *
   * - Retries follow the kind of email (DELIVERY above).
   * - Nothing stays in Redis once a job is done or has failed for good:
   *   rendered bodies hold codes and links (SEC-09). Failures are logged.
   * - If the queue can't take the job within ENQUEUE_TIMEOUT_MS (Redis
   *   down), the request answers 503 EMAIL_UNAVAILABLE instead of hanging
   *   (R-05). Callers that issue a code or link drop it when that happens.
   *
   * The body is rendered before enqueueing, so the message is locked in at
   * the moment the domain decided to send it.
   */
  private async send(
    msg: { to: string; subject: string; text: string; html?: string },
    kind: EmailDelivery,
  ): Promise<void> {
    const queued = this.queue.add(
      EmailJobName.GENERIC,
      {
        to: msg.to,
        kind,
        subject: msg.subject,
        text: msg.text,
        ...(msg.html ? { html: msg.html } : {}),
      } satisfies EmailJobPayload,
      { ...DELIVERY[kind], removeOnComplete: true, removeOnFail: true },
    );
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        queued,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error('timed out')),
            ENQUEUE_TIMEOUT_MS,
          );
        }),
      ]);
    } catch (err) {
      this.log.error(
        `Could not queue a ${kind} email to ${maskEmail(msg.to)}: ${(err as Error).message}`,
      );
      throw new ServiceUnavailableException({
        code: 'EMAIL_UNAVAILABLE',
        message:
          "We couldn't send the email just now. Please try again in a minute.",
        retryAfterSeconds: 60,
      });
    } finally {
      clearTimeout(timer);
    }
    this.log.debug(`queued a ${kind} email to ${maskEmail(msg.to)}`);
  }

  /**
   * Admin smoke-test path. Used by POST /admin/email/test to verify the
   * Redis ↔ BullMQ ↔ Nodemailer ↔ Gmail chain end-to-end without having
   * to trigger a real password-reset or OTP flow.
   */
  async enqueueTest(args: { to: string }): Promise<{ jobId: string }> {
    const { subject, text, html } = renderTestEmail();
    const job = await this.queue.add(
      EmailJobName.TEST,
      { to: args.to, subject, text, html } satisfies EmailJobPayload,
      {
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
        removeOnComplete: true,
        removeOnFail: true,
      },
    );
    return { jobId: String(job.id) };
  }
}
