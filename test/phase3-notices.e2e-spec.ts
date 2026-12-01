/**
 * Phase 3 regression suite, batch 3B: notices people get outside the app
 * (B-15, S-5), longer PIN locks (B-9) and the limit on password re-checks.
 * Runs only against a local database (see test/support/e2e-harness.ts).
 */
import Redis from 'ioredis';
import {
  bootHarness,
  DESK_PASSWORD,
  Harness,
  PASSWORD,
  suite,
} from './support/e2e-harness';

jest.setTimeout(60_000);

const REDIS_URL = `${process.env.E2E_REDIS_URL ?? 'redis://localhost:56480'}/8`;

suite('Phase 3B notices (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    const redis = new Redis(REDIS_URL);
    await redis.flushdb();
    redis.disconnect();
    // Throttling on, for the password re-check limit.
    h = await bootHarness({
      label: 'P3N',
      env: { THROTTLE_ENABLED: 'true', REDIS_URL },
    });
  });

  afterAll(async () => {
    await h?.close();
  });

  /** Notice emails sent after `from`, eventually (they go after commit). */
  async function noticesSince(from: number, to?: string) {
    for (let i = 0; i < 40; i++) {
      const sent = h.emails
        .slice(from)
        .filter((e) => e.method === 'sendNoticeEmail' && (!to || e.to === to));
      if (sent.length) return sent;
      await new Promise((r) => setTimeout(r, 50));
    }
    return [];
  }

  it('a PIN change is a security notice, in the app and by email', async () => {
    const from = h.emails.length;
    const res = await h.post('/me/transaction-pin', 'client', {
      password: PASSWORD,
      pin: '2580',
    });
    expect(res.status).toBe(200);
    const [mail] = await noticesSince(from, h.emailOf('client'));
    expect(mail.args).toMatchObject({
      headline: 'A transaction PIN was set on your account',
      advice: expect.stringContaining("If it wasn't"),
    });
    const row = await h.prisma.notification.findFirst({
      where: { userId: h.id.client, type: 'TRANSACTION_PIN_CHANGED' },
    });
    expect(row).not.toBeNull();
  });

  it('a contact email changed by an admin is told to both addresses', async () => {
    const old = h.emailOf('other');
    const next = `other-new-${h.suffix}@inbox.e2e.test`;
    const from = h.emails.length;
    const res = await h.patch(
      `/admin/users/${h.id.other}/contact-email`,
      'ga',
      {
        contactEmail: next,
      },
    );
    expect(res.status).toBeLessThan(300);
    await noticesSince(from, old);
    const sent = (await noticesSince(from)).map((e) => e.to).sort();
    expect(sent).toEqual([next, old].sort());
  });

  it('event emails respect a person who turned email off', async () => {
    const receipt = await h.receipt('client', { status: 'PENDING_APPROVAL' });
    const from = h.emails.length;
    const approved = await h.post(
      `/admin/receipts/${receipt.id}/approve`,
      'ta',
    );
    expect(approved.status).toBeLessThan(300);
    const [mail] = await noticesSince(from, h.emailOf('client'));
    expect(mail.args.advice).toBeUndefined();

    await h.prisma.user.update({
      where: { id: h.id.client },
      data: { notificationPrefs: { email: false } },
    });
    const second = await h.receipt('client', { status: 'PENDING_APPROVAL' });
    const after = h.emails.length;
    await h.post(`/admin/receipts/${second.id}/approve`, 'ta');
    await new Promise((r) => setTimeout(r, 500));
    expect(
      h.emails
        .slice(after)
        .filter(
          (e) => e.method === 'sendNoticeEmail' && e.to === h.emailOf('client'),
        ),
    ).toHaveLength(0);
  });

  it('desk PIN locks get longer each time, and the manager is told', async () => {
    const desk = async () => {
      const res = await h
        .api()
        .post('/store/v1/auth/warehouse-login')
        .send({
          email: `w1-${h.suffix}@desk.e2e.test`,
          password: DESK_PASSWORD,
        });
      return h.data(res).selectToken as string;
    };
    // One desk sign-in per round: the desk's own sign-in limit is 10 per
    // 15 minutes.
    const pick = (selectToken: string, pin: string) =>
      h
        .api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({ selectToken, managerId: h.id.wm, pin });

    const lockAfterFiveWrong = async () => {
      const token = await desk();
      let res;
      for (let i = 0; i < 5; i++) res = await pick(token, '0000');
      expect(res!.body.code).toBe('PIN_LOCKED');
      return res!.body.retryAfterSeconds as number;
    };
    const unlock = () =>
      h.prisma.user.update({
        where: { id: h.id.wm },
        data: { pinLockedUntil: new Date(Date.now() - 1000) },
      });

    const from = h.emails.length;
    expect(await lockAfterFiveWrong()).toBeLessThanOrEqual(15 * 60);
    const [mail] = await noticesSince(from, h.emailOf('wm'));
    expect(mail.args.headline).toBe('Your transaction PIN was locked');

    await unlock();
    expect(await lockAfterFiveWrong()).toBeGreaterThan(55 * 60);
    await unlock();
    expect(await lockAfterFiveWrong()).toBeGreaterThan(23 * 3600);

    // The right PIN, once unlocked, starts the count again.
    await unlock();
    expect((await pick(await desk(), '4321')).status).toBeLessThan(300);
    const row = await h.prisma.user.findUnique({
      where: { id: h.id.wm },
      select: { pinLockCount: true },
    });
    expect(row.pinLockCount).toBe(0);
  });

  it('password re-checks are limited per user, across routes (B-9)', async () => {
    await h.user('guesser', ['CLIENT'], h.id.tenantA);
    await h.login('guesser');
    for (let i = 0; i < 5; i++) {
      const res = await h.post('/me/two-factor/enable', 'guesser', {
        password: 'wrong-guess',
      });
      expect(res.status).toBe(403);
    }
    // A different route shares the count.
    const res = await h.post('/users/me/change-password', 'guesser', {
      currentPassword: 'wrong-guess',
      newPassword: 'Anoth3rGuess!',
      otp: '000000',
    });
    expect([res.status, res.body.code]).toEqual([429, 'RATE_LIMITED']);
  });
});
