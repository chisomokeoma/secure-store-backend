// Names shared between the EmailService (producer) and EmailProcessor
// (consumer). Job *name* is BullMQ's discriminator — different names can
// have different handlers in the processor. For now both branches go
// through the same Nodemailer call, but breaking them out lets us add
// per-kind metrics or different retry policies later.

export const EMAIL_QUEUE_NAME = 'email';

export enum EmailJobName {
  GENERIC = 'generic',
  TEST = 'test',
}

// What the processor receives. The body is fully rendered before enqueue
// (locked-in semantics — template edits don't retro-mutate queued jobs).
export interface EmailJobPayload {
  to: string;
  /** What kind of email it is (sets its retry policy), for the logs. */
  kind?: EmailDelivery;
  subject: string;
  text: string;
  // Reserved for the HTML template upgrade. The processor falls through
  // gracefully when this is absent.
  html?: string;
}

/**
 * How long each kind of email is worth retrying (R-06): a one-time code is
 * useless once it expires, a link lasts longer, a notice can wait.
 */
export type EmailDelivery = 'code' | 'link' | 'notice';

/** `a***@example.com`, for logs: never a full address (B-36). */
export function maskEmail(address: string): string {
  const at = address.indexOf('@');
  return at > 0 ? `${address[0]}***${address.slice(at)}` : '***';
}
