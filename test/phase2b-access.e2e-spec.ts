/**
 * Phase 2 regression suite, batch 2B (docs/backend-go-live-plan.md §5.3):
 * AZ-04…AZ-09 and EXP-04…EXP-06.
 *
 * Boots the real application against a disposable Postgres and Redis, like
 * the other phase suites, and only runs when E2E_DATABASE_URL points at
 * localhost (see phase0-security.e2e-spec.ts for the docker commands).
 *
 * Unlike the phase 1 and 2A suites, PIN and OTP checks are real here: the
 * email service is replaced by a recorder, and tests read the codes from it.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

jest.setTimeout(60_000);

const DB_URL = process.env.E2E_DATABASE_URL;
const runsLocally = !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
const suite = runsLocally ? describe : describe.skip;

const PASSWORD = 'Str0ngPassw0rd';
const DESK_PASSWORD = 'Desk-Passw0rd';
const PIN = '1234';

suite('Phase 2B access and exposure (e2e)', () => {
  let app: INestApplication;
  let uploadDir: string | undefined;
  let prisma: any;
  let withdrawals: any;
  let recon: any;
  let security: any;
  const id: Record<string, string> = {};
  const roleId: Record<string, string> = {};
  const token: Record<string, string> = {};
  const sent: Array<{ to: string; code: string; detail?: string }> = [];
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, who: string, activeRole?: string) => {
    req.set('Authorization', `Bearer ${token[who]}`);
    return activeRole ? req.set('X-Active-Role', activeRole) : req;
  };
  const post = (path: string, who: string, body: object = {}) =>
    as(api().post(`/store/v1${path}`), who).send(body);
  const get = (path: string, who: string) =>
    as(api().get(`/store/v1${path}`), who);

  const emailOf = (key: string) => `${key.toLowerCase()}-${suffix}@e2e.test`;
  const planned = () => new Date(Date.now() + 86_400_000).toISOString();
  /** The last code emailed to this user. */
  const codeFor = (key: string) => {
    const mail = [...sent].reverse().find((m) => m.to === emailOf(key));
    if (!mail) throw new Error(`no code sent to ${key}`);
    return mail;
  };

  async function user(
    key: string,
    roles: string[],
    tenantId: string,
    extra: Record<string, unknown> = {},
  ) {
    const u = await prisma.user.create({
      data: {
        email: emailOf(key),
        contactEmail: emailOf(key),
        password: await bcrypt.hash(PASSWORD, 4),
        firstName: key,
        lastName: 'E2E',
        tenantId,
        status: 'ACTIVE',
        roles: { create: roles.map((r) => ({ roleId: roleId[r] })) },
        ...extra,
      },
    });
    id[key] = u.id;
    return u;
  }

  /** A client with a profile in the tenant, optionally with PIN + 2FA. */
  async function client(key: string, tenantId: string, twoFactor = false) {
    await user(key, ['CLIENT'], tenantId, {
      transactionPinHash: await bcrypt.hash(PIN, 4),
      twoFactorEnabled: twoFactor,
    });
    await prisma.clientProfile.create({
      data: {
        userId: id[key],
        tenantId,
        clientCode: `CLT-P2B-${suffix}-${++seq}`,
      },
    });
  }

  const signIn = (key: string) =>
    api()
      .post('/store/v1/auth/login')
      .send({ email: emailOf(key), password: PASSWORD });

  async function login(key: string) {
    const res = await signIn(key);
    expect(res.status).toBeLessThan(300);
    token[key] = res.body.responseData.access_token;
    return res;
  }

  /** An approved, unsplit receipt. */
  async function receipt(
    owner: string,
    warehouseId = id.w1,
    quantity = '10',
    tenantId = id.tenantA,
  ) {
    const rid = randomUUID();
    const r = await prisma.receipt.create({
      data: {
        id: rid,
        receiptNumber: `WR-P2B-${suffix}-${++seq}`,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        tenantId,
        commodityId: id.maize,
        warehouseId,
        clientId: id[owner],
        quantity,
        rootReceiptId: rid,
        sourceTxnType: 'DEPOSIT',
        dateOfDeposit: new Date(Date.now() - 5 * 86_400_000),
      },
    });
    return r;
  }

  async function requestOwnCode(
    who: string,
    purpose: string,
    resourceId?: string,
  ) {
    const res = await post('/me/transactions/request-otp', who, {
      purpose,
      ...(resourceId ? { resourceId } : {}),
    });
    expect(res.status).toBe(200);
    return codeFor(who).code;
  }

  async function deskLogin(email: string, password = DESK_PASSWORD) {
    return api()
      .post('/store/v1/auth/warehouse-login')
      .send({ email, password });
  }

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET: `e2e-${'r'.repeat(60)}`,
      FRONTEND_URL: 'http://fe.e2e.test',
      STORAGE_PUBLIC_BASE_URL: 'http://api.e2e.test/store/v1',
      STORAGE_LOCAL_DIR: uploadDir,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_USER: '',
      SMTP_PASS: '',
      NODE_ENV: 'test',
      // Rate limits have their own suite (phase3-throttling).
      THROTTLE_ENABLED: 'false',
    });
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { Test } =
      require('@nestjs/testing') as typeof import('@nestjs/testing');
    const { AppModule } =
      require('../src/app.module') as typeof import('../src/app.module');
    const { configureApp } =
      require('../src/app.setup') as typeof import('../src/app.setup');
    const { EmailService } =
      require('../src/email/email.service') as typeof import('../src/email/email.service');
    const { PrismaService } =
      require('../src/prisma/prisma.service') as typeof import('../src/prisma/prisma.service');
    const { WithdrawalsService } =
      require('../src/withdrawals/withdrawals.service') as typeof import('../src/withdrawals/withdrawals.service');
    const { InventoryReconService } =
      require('../src/inventory/inventory.recon') as typeof import('../src/inventory/inventory.recon');
    const { SecurityService } =
      require('../src/security/security.service') as typeof import('../src/security/security.service');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const noop = async () => undefined;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailService)
      .useValue({
        sendTransactionOtpEmail: async (args: any) => {
          sent.push({ to: args.to, code: args.code, detail: args.detail });
        },
        sendAccountInviteEmail: noop,
        sendPasswordResetEmail: noop,
        enqueueTest: async () => ({ jobId: 'stub' }),
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    await app.listen(0, '127.0.0.1'); // see e2e-harness.ts
    prisma = app.get(PrismaService);
    const [{ db }] =
      await prisma.$queryRaw`SELECT current_database()::text AS db`;
    if (
      process.env.DATABASE_URL !== DB_URL ||
      db !== new URL(DB_URL!).pathname.slice(1)
    ) {
      throw new Error(`Refusing to seed: connected to "${db}"`);
    }
    withdrawals = app.get(WithdrawalsService);
    recon = app.get(InventoryReconService);
    security = app.get(SecurityService);

    // ── seed ──────────────────────────────────────────────────────────────
    for (const name of [
      'GLOBAL_ADMIN',
      'TENANT_ADMIN',
      'WAREHOUSE_MANAGER',
      'FINANCIER',
      'CLIENT',
    ]) {
      const r = await prisma.role.upsert({
        where: { name },
        update: {},
        create: { name },
      });
      roleId[name] = r.id;
    }
    const tenantA = await prisma.tenant.create({
      data: {
        name: `P2B A ${suffix}`,
        slug: `p2b-a-${suffix}`,
        type: 'INTERNAL',
      },
    });
    const tenantS = await prisma.tenant.create({
      data: {
        name: `P2B S ${suffix}`,
        slug: `p2b-s-${suffix}`,
        type: 'EXTERNAL',
        status: 'SUSPENDED',
      },
    });
    id.tenantA = tenantA.id;
    id.tenantS = tenantS.id;

    await user('ga', ['GLOBAL_ADMIN'], tenantA.id);
    await user('ta', ['TENANT_ADMIN'], tenantA.id);
    await user('wm', ['WAREHOUSE_MANAGER'], tenantA.id, {
      transactionPinHash: await bcrypt.hash('4321', 4),
    });
    await user('wm2', ['WAREHOUSE_MANAGER'], tenantA.id, {
      transactionPinHash: await bcrypt.hash('2468', 4),
    });
    await user('wmNoPin', ['WAREHOUSE_MANAGER'], tenantA.id);
    await user('wmIdle', ['WAREHOUSE_MANAGER'], tenantA.id);
    await client('client', tenantA.id, true);
    await client('client2', tenantA.id);
    await client('buyer', tenantA.id);
    await user('mixed', ['CLIENT', 'TENANT_ADMIN'], tenantS.id);
    await user('staffS', ['TENANT_ADMIN'], tenantS.id);

    const deskHash = await bcrypt.hash(DESK_PASSWORD, 4);
    for (const [key, tenantId, extra] of [
      [
        'w1',
        tenantA.id,
        { email: `w1-${suffix}@desk.e2e.test`, mustChangePassword: false },
      ],
      [
        'w2',
        tenantA.id,
        { email: `w2-${suffix}@desk.e2e.test`, mustChangePassword: true },
      ],
      [
        'wS',
        tenantS.id,
        { email: `ws-${suffix}@desk.e2e.test`, mustChangePassword: false },
      ],
    ] as const) {
      const w = await prisma.warehouse.create({
        data: {
          name: `P2B ${key} ${suffix}`,
          location: 'Kano',
          tenantId,
          passwordHash: deskHash,
          ...extra,
        },
      });
      id[key] = w.id;
    }
    for (const manager of ['wm', 'wm2', 'wmNoPin']) {
      await prisma.warehouseManagerAssignment.create({
        data: {
          tenantId: tenantA.id,
          warehouseId: id.w1,
          managerId: id[manager],
          assignedBy: id.ta,
        },
      });
    }
    const maize = await prisma.commodity.create({
      data: {
        name: `P2B maize ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        tenantId: tenantA.id,
      },
    });
    id.maize = maize.id;
    for (const warehouseId of [id.w1, id.w2]) {
      await prisma.warehouseCommodity.create({
        data: {
          warehouseId,
          commodityId: maize.id,
          tenantId: tenantA.id,
          storageFeePerUnit: 0,
        },
      });
    }
    await prisma.storageFeePolicy.create({
      data: {
        tenantId: tenantA.id,
        feeType: 'FLAT_RATE',
        rate: 100,
        billingFrequency: 'MONTHLY',
        gracePeriodDays: 0,
        latePenaltyPct: 0,
      },
    });
    const org = await prisma.financierOrg.create({
      data: { name: `P2B Bank ${suffix}`, status: 'ACTIVE' },
    });
    id.org = org.id;
    await user('fin', ['FINANCIER'], tenantA.id, { financierOrgId: org.id });
    await prisma.warehouseLink.create({
      data: {
        tenantId: tenantA.id,
        financierOrgId: org.id,
        warehouseId: id.w1,
        createdById: id.fin,
        status: 'ACTIVE',
      },
    });
    await prisma.warehouseLink.create({
      data: {
        tenantId: tenantA.id,
        financierOrgId: org.id,
        warehouseId: id.w2,
        createdById: id.fin,
        status: 'PENDING',
      },
    });

    for (const key of [
      'ga',
      'ta',
      'wm',
      'wmIdle',
      'client',
      'client2',
      'buyer',
      'fin',
    ])
      await login(key);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('AZ-09: a code is spent once, on success, for its own request', () => {
    it('works only for the receipt it was requested for', async () => {
      const r1 = await receipt('client');
      const r2 = await receipt('client');
      const code = await requestOwnCode('client', 'WITHDRAWAL', r1.id);
      const body = { quantity: 1, plannedDate: planned(), pin: PIN, otp: code };
      const other = await post('/withdrawals', 'client', {
        ...body,
        receiptId: r2.id,
      });
      expect([other.status, other.body.code]).toEqual([400, 'OTP_EXPIRED']);
      const own = await post('/withdrawals', 'client', {
        ...body,
        receiptId: r1.id,
      });
      expect(own.status).toBe(201);
    });

    it('is not burned by a request that fails its own checks', async () => {
      const r = await receipt('client');
      const code = await requestOwnCode('client', 'WITHDRAWAL', r.id);
      const tooMuch = await post('/withdrawals', 'client', {
        receiptId: r.id,
        quantity: 999,
        plannedDate: planned(),
        pin: PIN,
        otp: code,
      });
      expect(tooMuch.body.code).toBe('INSUFFICIENT_AVAILABLE_QUANTITY');
      const ok = await post('/withdrawals', 'client', {
        receiptId: r.id,
        quantity: 1,
        plannedDate: planned(),
        pin: PIN,
        otp: code,
      });
      expect(ok.status).toBe(201);
    });

    it('approves one of two pledges racing with the same code', async () => {
      const r = await receipt('client');
      const code = await requestOwnCode('client', 'LOAN', r.id);
      const body = {
        receiptId: r.id,
        financierId: id.org,
        quantity: '1',
        pin: PIN,
        otp: code,
      };
      const results = await Promise.all([
        post('/me/pledges', 'client', body),
        post('/me/pledges', 'client', body),
      ]);
      expect(results.map((x) => x.status).sort()).toEqual([201, 400]);
      expect(results.find((x) => x.status === 400)!.body.code).toBe(
        'OTP_EXPIRED',
      );
      const held = await prisma.receipt.count({
        where: { rootReceiptId: r.id, status: 'HELD_PLEDGE_PENDING' },
      });
      expect(held).toBe(1);
    });

    it('a checked code can be spent only once', async () => {
      // Two requests can both pass the check before either commits; the
      // spend inside the business transaction is what lets only one
      // through.
      const r = await receipt('client');
      const code = await requestOwnCode('client', 'WITHDRAWAL', r.id);
      const args = {
        userId: id.client,
        code,
        purpose: 'WITHDRAWAL',
        resourceId: r.id,
      };
      const [a, b] = await Promise.all([
        security.verifyOtp(args),
        security.verifyOtp(args),
      ]);
      await security.spendOtp(a);
      await expect(security.spendOtp(b)).rejects.toMatchObject({
        response: { code: 'OTP_EXPIRED' },
      });
    });

    it('needs the PIN and a code for a pledge when 2FA is on', async () => {
      const r = await receipt('client');
      const res = await post('/me/pledges', 'client', {
        receiptId: r.id,
        financierId: id.org,
        quantity: '1',
      });
      expect([res.status, res.body.code]).toEqual([400, 'PIN_REQUIRED']);
    });
  });

  describe('AZ-08: the depositor confirms what a manager does for them', () => {
    it("needs the depositor's code even when they have 2FA off", async () => {
      const r = await receipt('client2');
      const path = `/manager/clients/${id.client2}/withdrawals`;
      const body = { receiptId: r.id, quantity: 1, plannedDate: planned() };
      const without = await post(path, 'wm', body);
      expect([without.status, without.body.code]).toEqual([
        400,
        'OTP_REQUIRED',
      ]);

      const ask = await post(
        `/manager/clients/${id.client2}/transactions/request-otp`,
        'wm',
        { purpose: 'WITHDRAWAL', resourceId: r.id, quantity: 1 },
      );
      expect(ask.status).toBe(200);
      expect(ask.body.responseData.expiresInSeconds).toBe(600);
      const mail = codeFor('client2');
      expect(mail.detail).toContain(r.receiptNumber);
      expect(mail.detail).toContain('a withdrawal of 1 tonnes');

      const withCode = await post(path, 'wm', { ...body, otp: mail.code });
      expect(withCode.status).toBe(201);
    });

    it("the depositor's code works only for the quantity or price it names", async () => {
      const r = await receipt('client2');
      const ask = (terms: object) =>
        post(`/manager/clients/${id.client2}/transactions/request-otp`, 'wm', {
          resourceId: r.id,
          ...terms,
        });
      await ask({ purpose: 'WITHDRAWAL', quantity: 1 });
      const code = codeFor('client2').code;
      const withdraw = (quantity: number) =>
        post(`/manager/clients/${id.client2}/withdrawals`, 'wm', {
          receiptId: r.id,
          quantity,
          plannedDate: planned(),
          otp: code,
        });
      const other = await withdraw(2);
      expect([other.status, other.body.code]).toEqual([400, 'OTP_EXPIRED']);
      expect((await withdraw(1)).status).toBe(201);

      const lot = await receipt('client2');
      await post(
        `/manager/clients/${id.client2}/transactions/request-otp`,
        'wm',
        {
          purpose: 'TRADE',
          resourceId: lot.id,
          pricePerUnit: 1500.5,
        },
      );
      const mail = codeFor('client2');
      expect(mail.detail).toContain('₦1,500.50 per tonne');
      const list = (pricePerUnit: number) =>
        post(`/manager/clients/${id.client2}/trades`, 'wm', {
          receiptId: lot.id,
          pricePerUnit,
          otp: mail.code,
        });
      const cheaper = await list(1000);
      expect([cheaper.status, cheaper.body.code]).toEqual([400, 'OTP_EXPIRED']);
      expect((await list(1500.5)).status).toBe(201);
    });

    it("the depositor's code works only for its receipt", async () => {
      const a = await receipt('client2');
      const b = await receipt('client2');
      await post(
        `/manager/clients/${id.client2}/transactions/request-otp`,
        'wm',
        {
          purpose: 'TRADE',
          resourceId: a.id,
          pricePerUnit: 1000,
        },
      );
      const res = await post(`/manager/clients/${id.client2}/trades`, 'wm', {
        receiptId: b.id,
        pricePerUnit: 1000,
        otp: codeFor('client2').code,
      });
      expect([res.status, res.body.code]).toEqual([400, 'OTP_EXPIRED']);
    });

    it('refuses other purposes, and requests without a receipt or terms', async () => {
      const path = `/manager/clients/${id.client2}/transactions/request-otp`;
      const r = await receipt('client2');
      const results = await Promise.all([
        post(path, 'wm', { purpose: 'CHANGE_PASSWORD', resourceId: r.id }),
        post(path, 'wm', { purpose: 'WITHDRAWAL', quantity: 1 }),
        post(path, 'wm', { purpose: 'WITHDRAWAL', resourceId: r.id }),
        post(path, 'wm', { purpose: 'TRADE', resourceId: r.id }),
      ]);
      expect(results.map((x) => x.status)).toEqual([400, 400, 400, 400]);
    });

    it('parallel wrong guesses cannot get past five attempts', async () => {
      const r = await receipt('client2');
      await post(
        `/manager/clients/${id.client2}/transactions/request-otp`,
        'wm',
        {
          purpose: 'WITHDRAWAL',
          resourceId: r.id,
          quantity: 1,
        },
      );
      const right = codeFor('client2').code;
      const wrong = (i: number) =>
        String((Number(right) + 1 + i) % 1_000_000).padStart(6, '0');
      const path = `/manager/clients/${id.client2}/withdrawals`;
      const body = { receiptId: r.id, quantity: 1, plannedDate: planned() };
      const guesses = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          post(path, 'wm', { ...body, otp: wrong(i) }),
        ),
      );
      expect(guesses.every((g) => g.status === 400)).toBe(true);
      const late = await post(path, 'wm', { ...body, otp: right });
      expect(late.status).toBe(400);
      const otp = await prisma.transactionOtp.findFirst({
        where: { userId: id.client2, resourceId: { startsWith: r.id } },
        orderBy: { createdAt: 'desc' },
      });
      expect(otp.attempts).toBeLessThanOrEqual(5);
      expect(otp.usedAt).not.toBeNull();
    });
  });

  describe("AZ-09: a bank's code is tied to the pledge it accepts", () => {
    it('accepts only the pledge the code was requested for', async () => {
      const make = async () => {
        const r = await receipt('client2');
        const res = await post('/me/pledges', 'client2', {
          receiptId: r.id,
          financierId: id.org,
          quantity: '2',
        });
        expect(res.status).toBe(201);
        return res.body.responseData.id as string;
      };
      const p1 = await make();
      const p2 = await make();
      const ask = await post('/financier/otp/request', 'fin', {
        context: 'PLEDGE_ACCEPT',
        resourceId: p1,
      });
      expect(ask.body.responseData.expiresIn).toBe(600);
      const code = codeFor('fin').code;
      const wrong = await post(`/financier/pledges/${p2}/accept`, 'fin', {
        otp: code,
      });
      expect([wrong.status, wrong.body.code]).toEqual([400, 'OTP_EXPIRED']);
      const right = await post(`/financier/pledges/${p1}/accept`, 'fin', {
        otp: code,
      });
      expect(right.status).toBeLessThan(300);
    });
  });

  describe('AZ-05: the warehouse desk', () => {
    const select = (selectToken: string, managerId: string, pin?: string) =>
      api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({ selectToken, managerId, ...(pin ? { pin } : {}) });

    it('a manager proves who they are with their own PIN', async () => {
      const login = await deskLogin(`w1-${suffix}@desk.e2e.test`);
      expect(login.status).toBeLessThan(300);
      const { selectToken } = login.body.responseData;
      const noPin = await select(selectToken, id.wm);
      expect([noPin.status, noPin.body.code]).toEqual([400, 'PIN_REQUIRED']);
      const unset = await select(selectToken, id.wmNoPin, '1111');
      expect([unset.status, unset.body.code]).toEqual([400, 'PIN_NOT_SET']);
      const ok = await select(selectToken, id.wm, '4321');
      expect(ok.status).toBeLessThan(300);
      expect(ok.body.responseData.user.id).toBe(id.wm);
    });

    it('five wrong PINs lock it', async () => {
      const { selectToken } = (await deskLogin(`w1-${suffix}@desk.e2e.test`))
        .body.responseData;
      const left: number[] = [];
      for (let i = 0; i < 4; i++) {
        const res = await select(selectToken, id.wm2, '0000');
        expect([res.status, res.body.code]).toEqual([403, 'PIN_INCORRECT']);
        left.push(res.body.attemptsRemaining);
      }
      expect(left).toEqual([4, 3, 2, 1]);
      const fifth = await select(selectToken, id.wm2, '0000');
      expect([fifth.status, fifth.body.code]).toEqual([429, 'PIN_LOCKED']);
      expect(fifth.body.retryAfterSeconds).toBeGreaterThan(0);
      const right = await select(selectToken, id.wm2, '2468');
      expect([right.status, right.body.code]).toEqual([429, 'PIN_LOCKED']);
    });

    it('the forced password change token works once', async () => {
      const login = await deskLogin(`w2-${suffix}@desk.e2e.test`);
      const { changeToken } = login.body.responseData;
      expect(changeToken).toBeTruthy();
      const change = (newPassword: string) =>
        api()
          .post('/store/v1/auth/warehouse-login/change-password')
          .send({ changeToken, newPassword });
      expect((await change('N3w-Desk-Pass')).status).toBeLessThan(300);
      expect((await change('An0ther-Pass')).status).toBe(401);
    });
  });

  describe("AZ-06: a suspended organisation's staff can't work", () => {
    it('refuses the desk sign-in', async () => {
      const res = await deskLogin(`ws-${suffix}@desk.e2e.test`);
      expect([res.status, res.body.code]).toEqual([403, 'TENANT_SUSPENDED']);
    });

    it('signs a client who is also staff in as a client only', async () => {
      const res = await login('mixed');
      expect(res.body.responseData.user.roles).toEqual(['CLIENT']);
      const me = await get('/users/me', 'mixed');
      expect(me.body.responseData.roles).toEqual(['CLIENT']);
      const staffRoute = await get('/admin/managers', 'mixed');
      expect(staffRoute.status).toBe(403);
      const staffOnly = await signIn('staffS');
      expect([staffOnly.status, staffOnly.body.code]).toEqual([
        403,
        'TENANT_SUSPENDED',
      ]);
    });
  });

  describe('AZ-04: a manager sees only their warehouses', () => {
    let mine: any;
    let theirs: any;
    let theirWithdrawal: any;

    beforeAll(async () => {
      mine = await receipt('client2', id.w1);
      theirs = await receipt('client2', id.w2);
      theirWithdrawal = await withdrawals.createWithdrawalRequest(
        id.tenantA,
        { receiptId: theirs.id, quantity: 1, plannedDate: planned() },
        id.client2,
        id.client2,
      );
    });

    it('lists only their warehouses', async () => {
      const list = await get('/receipts?limit=100', 'wm');
      const ids = JSON.stringify(list.body.responseData);
      expect(ids).toContain(mine.id);
      expect(ids).not.toContain(theirs.id);
      const admin = JSON.stringify(
        (await get('/receipts?limit=100', 'ta')).body.responseData,
      );
      expect(admin).toContain(theirs.id);
      const idle = await get('/receipts', 'wmIdle');
      expect(JSON.stringify(idle.body.responseData)).not.toContain(mine.id);
    });

    it("can't open another warehouse's records", async () => {
      const results = await Promise.all([
        get(`/receipts/${theirs.id}`, 'wm'),
        get(`/manager/receipts/${theirs.id}`, 'wm'),
        get(`/withdrawals/${theirWithdrawal.id}`, 'wm'),
        get(`/manager/withdrawals/${theirWithdrawal.id}`, 'wm'),
        get(`/manager/transactions/WITHDRAWAL/${theirWithdrawal.id}`, 'wm'),
        get(`/manager/transactions/DEPOSIT/${theirs.id}`, 'wm'),
        post('/withdrawals/calculate', 'wm', {
          receiptId: theirs.id,
          quantity: 1,
        }),
      ]);
      expect(results.map((r) => r.status)).toEqual([
        404, 404, 404, 404, 404, 404, 404,
      ]);
      expect((await get(`/receipts/${mine.id}`, 'wm')).status).toBe(200);
    });
  });

  describe('EXP-04 and EXP-05', () => {
    it("shows a bank stock figures only where it's approved", async () => {
      const res = await get('/financier/warehouses', 'fin');
      const rows = res.body.responseData.items;
      const approved = rows.find((r: any) => r.warehouse.id === id.w1);
      const pending = rows.find((r: any) => r.warehouse.id === id.w2);
      expect(approved.totalStockValue).not.toBeNull();
      expect(pending.totalStockValue).toBeNull();
      expect(pending.clientCount).toBeNull();
    });

    it("gives tenant admins a bank's staff without contact details", async () => {
      const ta = await get(`/admin/financiers/${id.org}/users`, 'ta');
      expect(ta.status).toBe(200);
      expect(ta.body.responseData[0]).not.toHaveProperty('email');
      expect(ta.body.responseData[0]).not.toHaveProperty('phoneNumber');
      const ga = await get(`/admin/financiers/${id.org}/users`, 'ga');
      expect(ga.body.responseData[0].email).toBe(emailOf('fin'));
    });
  });

  describe('EXP-06: a trade gives the buyer a receipt of their own', () => {
    it('closes the sold lot and keeps each side to its own history', async () => {
      const lot = await receipt('client2', id.w1, '6');
      const listed = await post('/trades', 'client2', {
        receiptId: lot.id,
        pricePerUnit: 250,
      });
      expect(listed.status).toBe(201);
      const tradeId = listed.body.responseData.id;
      const settled = await post(`/trades/${tradeId}/settle`, 'ta', {
        buyerId: id.buyer,
      });
      expect(settled.status).toBeLessThan(300);

      const trade = await prisma.trade.findUnique({ where: { id: tradeId } });
      const sold = await prisma.receipt.findUnique({
        where: { id: trade.receiptId },
      });
      expect([sold.status, sold.clientId]).toEqual(['TRADED_OUT', id.client2]);
      const bought = await prisma.receipt.findFirstOrThrow({
        where: {
          sourceTxnType: 'TRADE',
          sourceTxnId: tradeId,
          parentReceiptId: null,
        },
      });
      expect(bought).toMatchObject({
        clientId: id.buyer,
        parentReceiptId: null,
        rootReceiptId: bought.id,
        status: 'ACTIVE',
      });
      expect(bought.quantity.toString()).toBe(sold.quantity.toString());

      const seller = await get(`/me/transactions/TRADE/${tradeId}`, 'client2');
      expect(seller.body.responseData.receiptLineage.id).toBe(sold.id);
      expect(JSON.stringify(seller.body.responseData)).not.toContain(bought.id);
      const buyer = await get(`/me/transactions/TRADE/${tradeId}`, 'buyer');
      expect(buyer.body.responseData.receiptLineage.id).toBe(bought.id);

      // An acquisition, not a deposit.
      const stats = await get('/me/transactions/stats', 'buyer');
      expect(stats.body.responseData.deposits).toBe(0);

      expect((await recon.verifyAll(id.tenantA)).failures).toEqual([]);
      expect((await recon.verifyHolders(id.tenantA)).failures).toEqual([]);
      expect((await recon.replayVerify(bought.id)).ok).toBe(true);
      expect((await recon.reconcileRoot(lot.id)).balanced).toBe(true);
    });
  });
});
