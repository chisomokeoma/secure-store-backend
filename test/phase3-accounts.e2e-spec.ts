/**
 * Phase 3 regression suite, batch 3B: accounts get a link to set their own
 * password instead of a temporary one that staff see (SEC-09, B-1), and
 * links are spent once (B-34). Runs only against a local database (see
 * test/support/e2e-harness.ts).
 */
import { bootHarness, Harness, suite } from './support/e2e-harness';

jest.setTimeout(60_000);

const NEW_PASSWORD = 'Own3dPassword!';

suite('Phase 3B accounts (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness({ label: 'P3B' });
  });

  afterAll(async () => {
    await h?.close();
  });

  const lastInvite = () =>
    h.emails.filter((e) => e.method === 'sendAccountInviteEmail').at(-1)!;
  const tokenOf = (url: string) => new URL(url).searchParams.get('token')!;
  const setPassword = (token: string, newPassword = NEW_PASSWORD) =>
    h.post('/auth/reset-password', undefined, { token, newPassword });

  describe('a client registered by a manager', () => {
    let clientId: string;
    let loginEmail: string;
    let inviteUrl: string;

    it('gets an invite, and nobody gets a password', async () => {
      const res = await h.post('/manager/clients', 'wm', {
        firstName: 'Ngozi',
        lastName: `Invite${h.suffix}`,
        email: `ngozi-${h.suffix}@inbox.e2e.test`,
      });
      expect(res.status).toBe(201);
      const body = h.data(res);
      expect(body.credentials).toEqual({ email: expect.any(String) });
      expect(JSON.stringify(body)).not.toMatch(/password/i);
      expect(body.invite.sentTo).toBe('n***@inbox.e2e.test');
      clientId = body.clientId;
      loginEmail = body.credentials.email;

      const mail = lastInvite();
      expect(mail.to).toBe(`ngozi-${h.suffix}@inbox.e2e.test`);
      expect(mail.args).toMatchObject({
        loginEmail,
        invitedBy: 'Your warehouse manager',
        reference: { label: 'Client ID', value: body.clientCode },
        expiresInHours: 72,
      });
      inviteUrl = mail.args.setPasswordUrl as string;
      expect(new URL(inviteUrl).searchParams.get('invite')).toBe('1');
      const link = await h.prisma.passwordResetToken.findFirst({
        where: { userId: clientId, usedAt: null },
      });
      expect(link.purpose).toBe('INVITE');
      const hours = (link.expiresAt.getTime() - Date.now()) / 3_600_000;
      expect(hours).toBeGreaterThan(71.9);
    });

    it("can't sign in until the client sets a password from the link", async () => {
      expect((await h.signIn(loginEmail, 'anything')).status).toBe(401);
      const weak = await setPassword(tokenOf(inviteUrl), 'short');
      expect([weak.status, weak.body.code]).toEqual([400, 'PASSWORD_TOO_WEAK']);
      expect((await setPassword(tokenOf(inviteUrl))).status).toBeLessThan(300);
      expect((await h.signIn(loginEmail, NEW_PASSWORD)).status).toBe(201);
      // The link worked once.
      expect((await setPassword(tokenOf(inviteUrl))).status).toBe(400);
    });

    it('a manager can send another link: a reset once the client has signed in', async () => {
      const res = await h.post(
        `/manager/clients/${clientId}/password-link`,
        'wm',
      );
      expect(res.status).toBe(201);
      expect(h.data(res).passwordLink).toMatchObject({
        purpose: 'RESET',
        sentTo: 'n***@inbox.e2e.test',
      });
      const log = await h.prisma.activityLog.findFirst({
        where: { entityId: clientId, action: 'client.password_link_sent' },
      });
      expect(log.userId).toBe(h.id.wm);
    });

    it('refuses a client with no email to send the link to', async () => {
      const res = await h.post('/manager/clients', 'wm', {
        firstName: 'No',
        lastName: `Email${h.suffix}`,
      });
      expect([res.status, res.body.code]).toEqual([
        400,
        'CONTACT_EMAIL_REQUIRED',
      ]);
    });
  });

  it('a link spent twice at the same moment sets one password', async () => {
    await h.user('racer', ['CLIENT'], h.id.tenantA);
    await h.post('/auth/forgot-password', undefined, {
      email: h.emailOf('racer'),
    });
    const url = h.emails
      .filter((e) => e.method === 'sendPasswordResetEmail')
      .at(-1)!.args.resetUrl as string;
    const results = await Promise.all([
      setPassword(tokenOf(url), 'Fir5tPassword!'),
      setPassword(tokenOf(url), 'Sec0ndPassword!'),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
  });

  describe('a manager added by a tenant admin', () => {
    let managerId: string;

    it('gets an invite; the admin sees no password', async () => {
      const res = await h.post('/admin/managers', 'ta', {
        personalInfo: {
          firstName: 'Musa',
          lastName: `Invite${h.suffix}`,
          contactEmail: `musa-${h.suffix}@inbox.e2e.test`,
        },
      });
      expect(res.status).toBe(201);
      const body = h.data(res);
      expect(JSON.stringify(body)).not.toMatch(
        /temporaryPassword|tempPassword/,
      );
      expect(body.invite.sentTo).toBe('m***@inbox.e2e.test');
      managerId = body.manager.id;
    });

    it('needs a contact email', async () => {
      const res = await h.post('/admin/managers', 'ta', {
        personalInfo: { firstName: 'No', lastName: `Mail${h.suffix}` },
      });
      expect([res.status, res.body.code]).toEqual([
        400,
        'CONTACT_EMAIL_REQUIRED',
      ]);
    });

    it('a reset by the admin sends a link instead of a password, audited', async () => {
      const res = await h.post(
        `/admin/managers/${managerId}/reset-password`,
        'ta',
      );
      expect(res.status).toBe(201);
      const body = h.data(res);
      expect(body.passwordLink).toMatchObject({ purpose: 'INVITE' });
      expect(JSON.stringify(body)).not.toMatch(/temporaryPassword/);
      // Only the newest link works.
      const live = await h.prisma.passwordResetToken.count({
        where: { userId: managerId, usedAt: null },
      });
      expect(live).toBe(1);
      const log = await h.prisma.activityLog.findFirst({
        where: { entityId: managerId, action: 'manager.password_link_sent' },
      });
      expect(log.userId).toBe(h.id.ta);
    });
  });

  it('when email is down, the account is still created and a link can follow', async () => {
    h.failEmails(true);
    try {
      const res = await h.post('/manager/clients', 'wm', {
        firstName: 'Later',
        lastName: `Link${h.suffix}`,
        email: `later-${h.suffix}@inbox.e2e.test`,
      });
      expect(res.status).toBe(201);
      expect(h.data(res).invite).toBeNull();
      h.failEmails(false);
      const again = await h.post(
        `/manager/clients/${h.data(res).clientId}/password-link`,
        'wm',
      );
      expect(h.data(again).passwordLink.purpose).toBe('INVITE');
    } finally {
      h.failEmails(false);
    }
  });
});
