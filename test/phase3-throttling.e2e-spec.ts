/**
 * Phase 3 regression suite: rate limits (SEC-06, B-3). Boots with
 * throttling on and its own Redis database, emptied first, so earlier runs
 * don't count. Runs only against a local database (see
 * test/support/e2e-harness.ts).
 */
import Redis from 'ioredis';
import { bootHarness, Harness, suite } from './support/e2e-harness';

jest.setTimeout(60_000);

const REDIS_URL = `${process.env.E2E_REDIS_URL ?? 'redis://localhost:56480'}/7`;

suite('Phase 3 rate limits (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    const redis = new Redis(REDIS_URL);
    await redis.flushdb();
    redis.disconnect();
    h = await bootHarness({
      label: 'P3T',
      env: { THROTTLE_ENABLED: 'true', REDIS_URL },
    });
  });

  afterAll(async () => {
    await h?.close();
  });

  const expectLimited = (res: { status: number; body: any; headers: any }) => {
    expect([res.status, res.body.code]).toEqual([429, 'RATE_LIMITED']);
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(Number(res.headers['retry-after'])).toBe(res.body.retryAfterSeconds);
  };

  it('limits sign-in attempts per account, without blocking others', async () => {
    await h.client('fresh', h.id.tenantA);
    const email = h.emailOf('fresh');
    for (let i = 0; i < 10; i++) {
      const res = await h.signIn(email, 'wrong-password');
      expect(res.status).toBe(401);
    }
    expectLimited(await h.signIn(email, 'wrong-password'));
    // The right password doesn't get round it either.
    expectLimited(await h.signIn(email));
    // Another account signs in as usual.
    const ok = await h.signIn(h.emailOf('client'));
    expect(ok.status).toBe(201);
  });

  it('sends at most 3 reset links an hour to one address', async () => {
    const email = h.emailOf('ta');
    const sentBefore = h.emails.length;
    for (let i = 0; i < 3; i++) {
      const res = await h.post('/auth/forgot-password', undefined, { email });
      expect(res.status).toBe(201);
    }
    expectLimited(await h.post('/auth/forgot-password', undefined, { email }));
    const sent = h.emails
      .slice(sentBefore)
      .filter((e) => e.method === 'sendPasswordResetEmail');
    expect(sent).toHaveLength(3);
  });

  it('refuses the 11th identity lookup in a minute (B-3)', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await h.get(
        `/manager/clients/lookup?identifier=1234567890${i}`,
        'wm',
      );
      expect(res.status).toBe(200);
    }
    expectLimited(
      await h.get('/manager/clients/lookup?identifier=12345678909', 'wm'),
    );
    // Counted per manager: another manager isn't affected.
    await h.user('wm2', ['WAREHOUSE_MANAGER'], h.id.tenantA);
    await h.login('wm2');
    const other = await h.get(
      '/manager/clients/lookup?identifier=12345678909',
      'wm2',
    );
    expect(other.status).toBe(200);
  });

  it('limits code requests per user and purpose', async () => {
    const ask = (purpose: string) =>
      h.post('/me/transactions/request-otp', 'client', { purpose });
    for (let i = 0; i < 5; i++) {
      expect((await ask('CHANGE_PASSWORD')).status).toBeLessThan(300);
    }
    expectLimited(await ask('CHANGE_PASSWORD'));
    // A code for something else is counted apart.
    expect((await ask('DISABLE_2FA')).status).not.toBe(429);
  });

  it("a forged token does not spend someone else's allowance", async () => {
    const forged = h.token.client.slice(0, -4) + 'AAAA';
    for (let i = 0; i < 6; i++) {
      await h
        .api()
        .post('/store/v1/me/transactions/request-otp')
        .set('Authorization', `Bearer ${forged}`)
        .send({ purpose: 'WITHDRAWAL' });
    }
    const res = await h.post('/me/transactions/request-otp', 'client', {
      purpose: 'WITHDRAWAL',
    });
    expect(res.status).not.toBe(429);
  });
});
