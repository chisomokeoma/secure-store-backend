import { Logger } from '@nestjs/common';
import { OnWorkerEvent, Processor, WorkerHost } from '@nestjs/bullmq';
import { Job, UnrecoverableError } from 'bullmq';
import { createTransport, Transporter } from 'nodemailer';
import { EMAIL_QUEUE_NAME, EmailJobPayload, maskEmail } from './email.types';
import { redisOptions } from '../common/redis';

/**
 * Background worker that drains the `email` queue and ships each job via
 * Nodemailer. Built around three properties:
 *
 *   1. A single Nodemailer transporter is created once on boot and reused
 *      for the worker's lifetime. SMTP connections are pooled so we don't
 *      re-handshake on every job. This is the right tradeoff for our
 *      volume; tearing down per-job is wasteful for transactional email.
 *
 *   2. The `process()` method ONLY does SMTP. Rendering, fan-out, retry
 *      policy, and dead-letter retention are all owned by the EmailService
 *      / BullMQ machinery, not here.
 *
 *   3. Any throw inside `process()` is a signal to BullMQ to retry per
 *      the job's attempts/backoff policy. We let real network/SMTP errors
 *      propagate; we only swallow input-shape errors so they don't burn
 *      the retry budget on a malformed payload.
 */
// The worker's own connection keeps ioredis's defaults, so it waits out a
// Redis outage and resumes; the producer fails fast instead (email.module).
// Three jobs at a time, matching the SMTP pool below.
@Processor(EMAIL_QUEUE_NAME, { connection: redisOptions(), concurrency: 3 })
export class EmailProcessor extends WorkerHost {
  private readonly log = new Logger(EmailProcessor.name);
  private readonly transporter: Transporter;
  private readonly from: string;
  /** EMAIL_TRANSPORT=log: write emails to the log instead of sending. */
  private readonly toLog: boolean;

  constructor() {
    super();

    // For local work without a mail server (R-16, the FE's question F):
    // every email's subject and text, codes and links included, go to the
    // log. Never in production, where it would put secrets in the logs.
    this.toLog = process.env.EMAIL_TRANSPORT === 'log';
    if (this.toLog && process.env.NODE_ENV === 'production') {
      throw new Error('EMAIL_TRANSPORT=log is refused in production.');
    }

    // `||`: a blank line in .env means the default, as it does elsewhere.
    const host = process.env.SMTP_HOST || 'smtp.gmail.com';
    const port = Number(process.env.SMTP_PORT || 465);
    const user = process.env.SMTP_USER;
    const pass = process.env.SMTP_PASS;
    this.from =
      process.env.SMTP_FROM || (user ? `SecureStore <${user}>` : 'SecureStore');

    if (this.toLog) {
      this.log.warn(
        'EMAIL_TRANSPORT=log: emails are written to this log, not sent.',
      );
    } else if (!user || !pass) {
      this.log.warn(
        'SMTP_USER / SMTP_PASS not configured — outbound email will fail at send time. Set both in .env and restart.',
      );
    }

    // `secure: true` uses TLS from the start on port 465 (Gmail's
    // implicit-TLS port). Port 587 + `secure: false` is the STARTTLS
    // alternative; we pick 465 to avoid the upgrade dance.
    this.transporter = createTransport({
      host,
      port,
      secure: port === 465,
      auth: user && pass ? { user, pass } : undefined,
      pool: true,
      maxConnections: 3,
      maxMessages: 100,
    });
  }

  async process(job: Job<EmailJobPayload>): Promise<{ messageId: string }> {
    const { to, subject, text, html } = job.data;
    if (!to || !subject || !text) {
      // Malformed payload: it will never succeed, so fail it for good
      // instead of burning retries, and say why.
      this.log.error(
        `job ${job.id} dropped: payload missing required field(s) ` +
          `(to=${!!to} subject=${!!subject} text=${!!text})`,
      );
      throw new UnrecoverableError(
        'Email job payload is missing required fields.',
      );
    }

    if (this.toLog) {
      this.log.log(`[email to ${to}] ${subject}\n${text}\n[end of email]`);
      return { messageId: `log-${job.id}` };
    }

    const info = await this.transporter.sendMail({
      from: this.from,
      to,
      subject,
      text,
      ...(html ? { html } : {}),
    });
    return { messageId: info.messageId };
  }

  // ── Structured lifecycle logs — visible in your normal Nest output ──
  @OnWorkerEvent('active')
  onActive(job: Job<EmailJobPayload>) {
    this.log.log(
      `job ${job.id} started: kind=${job.data.kind ?? job.name} to=${maskEmail(job.data.to ?? '')} attempt=${job.attemptsMade + 1}/${job.opts.attempts ?? 1}`,
    );
  }

  @OnWorkerEvent('completed')
  onCompleted(job: Job<EmailJobPayload>, result: { messageId: string }) {
    this.log.log(
      `job ${job.id} delivered: messageId=${result?.messageId} to=${maskEmail(job.data.to ?? '')}`,
    );
  }

  @OnWorkerEvent('failed')
  onFailed(job: Job<EmailJobPayload> | undefined, err: Error) {
    if (!job) {
      this.log.error(`worker failure with no job context: ${err.message}`);
      return;
    }
    const attemptsLeft = (job.opts.attempts ?? 1) - job.attemptsMade;
    // The last failure is an ERROR, so alerting can page on it.
    const final = attemptsLeft <= 0 || err instanceof UnrecoverableError;
    const level: 'warn' | 'error' = final ? 'error' : 'warn';
    this.log[level](
      `job ${job.id} failed: kind=${job.data.kind ?? job.name} to=${maskEmail(job.data.to ?? '')} attempt=${job.attemptsMade}/${job.opts.attempts ?? 1} attemptsLeft=${attemptsLeft} reason=${err.message}`,
    );
  }
}
