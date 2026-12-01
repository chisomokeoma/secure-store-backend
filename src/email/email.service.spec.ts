import { ServiceUnavailableException } from '@nestjs/common';
import { EmailService } from './email.service';

const otp = {
  to: 'ada@example.com',
  code: '123456',
  purpose: 'WITHDRAWAL',
  expiresInMinutes: 10,
};

describe('EmailService', () => {
  it('queues codes with short retries and keeps nothing in Redis', async () => {
    const add = jest.fn().mockResolvedValue({ id: '1' });
    await new EmailService({ add } as never).sendTransactionOtpEmail(otp);
    const [, payload, options] = add.mock.calls[0];
    expect(payload).toMatchObject({ to: otp.to, kind: 'code' });
    expect(options).toMatchObject({
      attempts: 6,
      backoff: { type: 'exponential', delay: 2_000 },
      removeOnComplete: true,
      removeOnFail: true,
    });
  });

  it('answers 503 EMAIL_UNAVAILABLE when the queue refuses the job', async () => {
    const add = jest.fn().mockRejectedValue(new Error('Stream not writeable'));
    const sent = new EmailService({ add } as never).sendTransactionOtpEmail(
      otp,
    );
    await expect(sent).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(sent).rejects.toMatchObject({
      response: { code: 'EMAIL_UNAVAILABLE', retryAfterSeconds: 60 },
    });
  });

  it('gives up waiting for the queue after 3 seconds', async () => {
    jest.useFakeTimers();
    try {
      const add = jest.fn().mockReturnValue(new Promise(() => undefined));
      const sent = new EmailService({ add } as never).sendTransactionOtpEmail(
        otp,
      );
      const outcome = expect(sent).rejects.toMatchObject({
        response: { code: 'EMAIL_UNAVAILABLE' },
      });
      await jest.advanceTimersByTimeAsync(3_000);
      await outcome;
    } finally {
      jest.useRealTimers();
    }
  });
});
