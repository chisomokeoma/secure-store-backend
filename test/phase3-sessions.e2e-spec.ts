/**
 * Phase 3 regression suite, batch 3B: signed-in sessions (AUTH-01) and
 * their lengths (decision D-18). Runs only against a local database (see
 * test/support/e2e-harness.ts).
 */
import { JwtService } from '@nestjs/jwt';
import {
  bootHarness,
  DESK_PASSWORD,
  Harness,
  PASSWORD,
  PIN,
  suite,
} from './support/e2e-harness';

jest.setTimeout(60_000);

const MINUTE = 60_000;

suite('Phase 3B sessions (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness({ label: 'P3S' });
  });

  afterAll(async () => {
    await h?.close();
  });

  /** A fresh sign-in, kept apart from the harness's own tokens. */
  async function signInAs(key: string, password = PASSWORD) {
    const res = await h.signIn(h.emailOf(key), password);
    expect(res.status).toBe(201);
    return h.data(res) as {
      access_token: string;
      session: { expiresAt: string; idleTimeoutSeconds: number };
    };
  }
  const me = (token: string) =>
    h.api().get('/store/v1/auth/me').set('Authorization', `Bearer ${token}`);
  const sessionOf = (token: string) =>
    new JwtService().decode<{ sid: string }>(token).sid;
  const expectEnded = async (token: string) => {
    const res = await me(token);
    expect([res.status, res.body.code]).toEqual([401, 'SESSION_EXPIRED']);
  };

  it('signs in to a session: a day long, 30 idle minutes for a client and 15 for staff', async () => {
    const client = await signInAs('client');
    expect(client.session.idleTimeoutSeconds).toBe(30 * 60);
    const hours =
      (new Date(client.session.expiresAt).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(23.9);
    expect((await signInAs('ta')).session.idleTimeoutSeconds).toBe(15 * 60);
    expect((await me(client.access_token)).status).toBe(200);
    const user = await h.prisma.user.findUnique({
      where: { id: h.id.client },
      select: { lastLoginAt: true },
    });
    expect(Date.now() - user.lastLoginAt.getTime()).toBeLessThan(MINUTE);
  });

  it('signing out ends that session only', async () => {
    const one = await signInAs('other');
    const two = await signInAs('other');
    const out = await h
      .api()
      .post('/store/v1/auth/logout')
      .set('Authorization', `Bearer ${one.access_token}`);
    expect(out.status).toBe(201);
    await expectEnded(one.access_token);
    expect((await me(two.access_token)).status).toBe(200);
  });

  it('ends a session left idle too long, or past its end', async () => {
    const idle = await signInAs('client');
    await h.prisma.userSession.update({
      where: { id: sessionOf(idle.access_token) },
      data: { lastSeenAt: new Date(Date.now() - 31 * MINUTE) },
    });
    await expectEnded(idle.access_token);

    const staff = await signInAs('ta');
    await h.prisma.userSession.update({
      where: { id: sessionOf(staff.access_token) },
      data: { lastSeenAt: new Date(Date.now() - 16 * MINUTE) },
    });
    await expectEnded(staff.access_token);

    const over = await signInAs('client');
    await h.prisma.userSession.update({
      where: { id: sessionOf(over.access_token) },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await expectEnded(over.access_token);
  });

  it('keeps an active session alive', async () => {
    const s = await signInAs('client');
    await h.prisma.userSession.update({
      where: { id: sessionOf(s.access_token) },
      data: { lastSeenAt: new Date(Date.now() - 20 * MINUTE) },
    });
    expect((await me(s.access_token)).status).toBe(200);
    // The request counted as activity.
    await new Promise((r) => setTimeout(r, 100));
    const row = await h.prisma.userSession.findUnique({
      where: { id: sessionOf(s.access_token) },
    });
    expect(Date.now() - row.lastSeenAt.getTime()).toBeLessThan(MINUTE);
  });

  it('refuses a token from before sessions (no sid)', async () => {
    const legacy = new JwtService({ secret: h.env.JWT_SECRET }).sign(
      {
        typ: 'access',
        sub: h.id.client,
        email: h.emailOf('client'),
        roles: ['CLIENT'],
        tenantId: h.id.tenantA,
      },
      { expiresIn: '1h' },
    );
    await expectEnded(legacy);
  });

  it('a password change ends the other sessions, not the one that made it', async () => {
    await h.user('changer', ['CLIENT'], h.id.tenantA);
    const current = await signInAs('changer');
    const elsewhere = await signInAs('changer');
    const asCurrent = (path: string, body: object) =>
      h
        .api()
        .post(`/store/v1${path}`)
        .set('Authorization', `Bearer ${current.access_token}`)
        .send(body);
    expect(
      (
        await asCurrent('/me/transactions/request-otp', {
          purpose: 'CHANGE_PASSWORD',
        })
      ).status,
    ).toBeLessThan(300);
    const code = h.emails
      .filter((e) => e.method === 'sendTransactionOtpEmail')
      .at(-1)!.args.code as string;
    const res = await asCurrent('/users/me/change-password', {
      currentPassword: PASSWORD,
      newPassword: 'N3wPassword!x',
      otp: code,
    });
    expect(res.status).toBeLessThan(300);
    expect((await me(current.access_token)).status).toBe(200);
    await expectEnded(elsewhere.access_token);
  });

  it('a password reset ends every session', async () => {
    await h.user('resetter', ['CLIENT'], h.id.tenantA);
    const before = await signInAs('resetter');
    await h.post('/auth/forgot-password', undefined, {
      email: h.emailOf('resetter'),
    });
    const link = h.emails
      .filter((e) => e.method === 'sendPasswordResetEmail')
      .at(-1)!.args.resetUrl as string;
    const token = new URL(link).searchParams.get('token');
    const res = await h.post('/auth/reset-password', undefined, {
      token,
      newPassword: 'R3setPassword!x',
    });
    expect(res.status).toBeLessThan(300);
    await expectEnded(before.access_token);
  });

  it('a disabled account is signed out at once, with its sign-in code', async () => {
    await h.user('leaver', ['CLIENT'], h.id.tenantA);
    const s = await signInAs('leaver');
    const off = await h.post(`/admin/users/${h.id.leaver}/disable`, 'ga', {
      reason: 'left',
    });
    expect(off.status).toBeLessThan(300);
    const res = await me(s.access_token);
    expect([res.status, res.body.code]).toEqual([403, 'USER_INACTIVE']);
  });

  it("a suspended organisation's staff are signed out; its clients aren't", async () => {
    const staff = await signInAs('taB');
    const client = await signInAs('clientB');
    const res = await h.post(`/admin/tenants/${h.id.tenantB}/suspend`, 'ga', {
      reason: 'unpaid',
    });
    expect(res.status).toBeLessThan(300);
    const refused = await me(staff.access_token);
    expect([refused.status, refused.body.code]).toEqual([
      403,
      'TENANT_SUSPENDED',
    ]);
    expect((await me(client.access_token)).status).toBe(200);
  });

  describe('the warehouse desk', () => {
    async function deskSignIn() {
      const desk = await h
        .api()
        .post('/store/v1/auth/warehouse-login')
        .send({
          email: `w1-${h.suffix}@desk.e2e.test`,
          password: DESK_PASSWORD,
        });
      expect(desk.status).toBeLessThan(300);
      const res = await h
        .api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({
          selectToken: h.data(desk).selectToken,
          managerId: h.id.wm,
          pin: PIN,
        });
      expect(res.status).toBeLessThan(300);
      return h.data(res) as {
        access_token: string;
        session: { expiresAt: string; idleTimeoutSeconds: number };
      };
    }

    it('lasts one shift, with 15 idle minutes', async () => {
      const s = await deskSignIn();
      expect(s.session.idleTimeoutSeconds).toBe(15 * 60);
      const hours =
        (new Date(s.session.expiresAt).getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(9.9);
      expect(hours).toBeLessThanOrEqual(10);
      const row = await h.prisma.userSession.findUnique({
        where: { id: sessionOf(s.access_token) },
      });
      expect(row).toMatchObject({ kind: 'DESK', warehouseId: h.id.w1 });
    });

    it('ends when the desk password is reset, but not personal sessions', async () => {
      const desk = await deskSignIn();
      const personal = await signInAs('wm');
      const res = await h.post(
        `/admin/warehouses/${h.id.w1}/credentials/reset-password`,
        'ta',
      );
      expect(res.status).toBeLessThan(300);
      await expectEnded(desk.access_token);
      expect((await me(personal.access_token)).status).toBe(200);
    });
  });
});
