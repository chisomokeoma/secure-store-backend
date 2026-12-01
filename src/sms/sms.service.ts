import { Injectable, Logger } from '@nestjs/common';
import { maskPhone } from './phone';

/**
 * Text messages (decision D-19): depositors get their one-time codes by
 * SMS as well as email. The transport is chosen by SMS_TRANSPORT:
 *
 * - unset: SMS is off;
 * - `log`: write each message to the log (local work; refused in
 *   production, as the messages hold codes);
 * - `termii`: Termii's transactional route (TERMII_API_KEY, SMS_SENDER_ID,
 *   TERMII_BASE_URL, TERMII_CHANNEL).
 *
 * A message that can't be sent is logged, never thrown: email still
 * carries the code.
 */
@Injectable()
export class SmsService {
  private readonly log = new Logger(SmsService.name);

  get enabled(): boolean {
    return !!this.transport();
  }

  /** Sends `text` to an E.164 number; true when the provider took it. */
  async send(to: string, text: string): Promise<boolean> {
    const transport = this.transport();
    if (!transport) return false;
    try {
      if (transport === 'log') {
        this.log.log(`[sms to ${to}] ${text}`);
        return true;
      }
      return await this.sendWithTermii(to, text);
    } catch (err) {
      this.log.warn(
        `SMS to ${maskPhone(to)} not sent: ${(err as Error).message}`,
      );
      return false;
    }
  }

  private transport(): 'log' | 'termii' | null {
    const value = process.env.SMS_TRANSPORT?.trim();
    if (value === 'log') {
      return process.env.NODE_ENV === 'production' ? null : 'log';
    }
    return value === 'termii' ? 'termii' : null;
  }

  private async sendWithTermii(to: string, text: string): Promise<boolean> {
    const base = (
      process.env.TERMII_BASE_URL || 'https://api.ng.termii.com'
    ).replace(/\/+$/, '');
    const res = await fetch(`${base}/api/sms/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: process.env.TERMII_API_KEY,
        to: to.replace(/^\+/, ''),
        from: process.env.SMS_SENDER_ID || 'SecureStore',
        sms: text,
        type: 'plain',
        // `dnd` reaches numbers on Do-Not-Disturb: the transactional route.
        channel: process.env.TERMII_CHANNEL || 'dnd',
      }),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) {
      throw new Error(`Termii answered ${res.status}`);
    }
    return true;
  }
}
