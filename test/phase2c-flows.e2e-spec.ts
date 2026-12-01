/**
 * Phase 2 regression suite, batch 2C (docs/backend-go-live-plan.md §5.3):
 * the broken flows FLOW-03…FLOW-06, FLOW-08…FLOW-11 and FLOW-14.
 *
 * Boots the real application against a disposable Postgres and Redis, like
 * the other phase suites, and only runs when E2E_DATABASE_URL points at
 * localhost (see phase0-security.e2e-spec.ts for the docker commands).
 *
 * PIN and OTP checks are stubbed: batch 2B's suite covers them.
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
const OTP = '123456';

suite('Phase 2C flows (e2e)', () => {
  let app: INestApplication;
  let uploadDir: string | undefined;
  let prisma: any;
  let withdrawals: any;
  let pledges: any;
  let trades: any;
  let recon: any;
  const id: Record<string, string> = {};
  const roleId: Record<string, string> = {};
  const token: Record<string, string> = {};
  const resetMails: Array<{ to: string }> = [];
  const invites: Array<{ to: string; setPasswordUrl: string }> = [];
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, who: string) =>
    req.set('Authorization', `Bearer ${token[who]}`);
  const post = (path: string, who: string, body: object = {}) =>
    as(api().post(`/store/v1${path}`), who).send(body);
  const patch = (path: string, who: string, body: object) =>
    as(api().patch(`/store/v1${path}`), who).send(body);
  const get = (path: string, who: string) =>
    as(api().get(`/store/v1${path}`), who);
  const emailOf = (key: string) => `${key.toLowerCase()}-${suffix}@e2e.test`;
  const planned = () => new Date(Date.now() + 86_400_000).toISOString();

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

  async function client(key: string, tenantId: string) {
    await user(key, ['CLIENT'], tenantId);
    const p = await prisma.clientProfile.create({
      data: {
        userId: id[key],
        tenantId,
        clientCode: `CLT-P2C-${suffix}-${++seq}`,
      },
    });
    id[`${key}Profile`] = p.id;
  }

  const signIn = (key: string, password = PASSWORD) =>
    api()
      .post('/store/v1/auth/login')
      .send({ email: emailOf(key), password });

  async function login(key: string) {
    const res = await signIn(key);
    expect(res.status).toBeLessThan(300);
    token[key] = res.body.responseData.access_token;
  }

  async function receipt(
    owner: string,
    quantity = '10',
    commodityId = id.maize,
    tenantId = id.tenantA,
    warehouseId = id.w1,
  ) {
    const rid = randomUUID();
    return prisma.receipt.create({
      data: {
        id: rid,
        receiptNumber: `WR-P2C-${suffix}-${++seq}`,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        tenantId,
        commodityId,
        warehouseId,
        clientId: id[owner],
        quantity,
        rootReceiptId: rid,
        sourceTxnType: 'DEPOSIT',
        dateOfDeposit: new Date(Date.now() - 5 * 86_400_000),
      },
    });
  }

  const withdrawal = async (owner = 'client') =>
    withdrawals.createWithdrawalRequest(
      id.tenantA,
      {
        receiptId: (await receipt(owner)).id,
        quantity: 2,
        plannedDate: planned(),
      },
      id[owner],
      id[owner],
    );

  /** A lien of `liened` on a fresh lot of 10: the leaves after acceptance. */
  async function lienedLot(liened = '4', owner = 'client') {
    const lot = await receipt(owner);
    const pledge = await pledges.createPledge(id[owner], {
      receiptId: lot.id,
      financierId: id.org,
      quantity: liened,
    });
    await pledges.acceptPledge(id.fin, pledge.id, { otp: OTP });
    const leaves = await prisma.receipt.findMany({
      where: { rootReceiptId: lot.id, isParent: false },
    });
    return {
      lot,
      pledgeId: pledge.id,
      held: leaves.find((l: any) => l.status === 'HELD_LIEN'),
      free: leaves.find((l: any) => l.status === 'ACTIVE'),
      lien: await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: pledge.id },
      }),
    };
  }

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET: `e2e-${'s'.repeat(60)}`,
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
    const { SecurityService } =
      require('../src/security/security.service') as typeof import('../src/security/security.service');
    const { WithdrawalsService } =
      require('../src/withdrawals/withdrawals.service') as typeof import('../src/withdrawals/withdrawals.service');
    const { PledgesService } =
      require('../src/pledges/pledges.service') as typeof import('../src/pledges/pledges.service');
    const { TradesService } =
      require('../src/trades/trades.service') as typeof import('../src/trades/trades.service');
    const { InventoryReconService } =
      require('../src/inventory/inventory.recon') as typeof import('../src/inventory/inventory.recon');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const noop = async () => undefined;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailService)
      .useValue({
        sendTransactionOtpEmail: noop,
        sendAccountInviteEmail: async (args: any) => {
          invites.push(args);
        },
        sendPasswordResetEmail: async (args: any) => {
          resetMails.push({ to: args.to });
        },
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
    const security = app.get(SecurityService);
    jest.spyOn(security, 'verifyOtp').mockResolvedValue(null as never);
    jest.spyOn(security, 'verifyTransactionAuth').mockResolvedValue(null);
    jest
      .spyOn(security, 'requestTransactionOtp')
      .mockResolvedValue({ expiresInSeconds: 600 } as never);
    withdrawals = app.get(WithdrawalsService);
    pledges = app.get(PledgesService);
    trades = app.get(TradesService);
    recon = app.get(InventoryReconService);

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
        name: `P2C A ${suffix}`,
        slug: `p2c-a-${suffix}`,
        type: 'INTERNAL',
      },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: `P2C B ${suffix}`, slug: `p2c-b-${suffix}` },
    });
    id.tenantA = tenantA.id;
    id.tenantB = tenantB.id;
    await user('ga', ['GLOBAL_ADMIN'], tenantA.id);
    await user('ta', ['TENANT_ADMIN'], tenantA.id);
    await user('wm', ['WAREHOUSE_MANAGER'], tenantA.id);
    await user('wmOther', ['WAREHOUSE_MANAGER'], tenantA.id);
    await client('client', tenantA.id);
    await client('client2', tenantA.id);
    await client('buyer', tenantA.id);
    await user('taB', ['TENANT_ADMIN'], tenantB.id);
    await client('clientB', tenantB.id);

    for (const [key, tenantId] of [
      ['w1', tenantA.id],
      ['w2', tenantA.id],
      ['wB', tenantB.id],
    ] as const) {
      const w = await prisma.warehouse.create({
        data: { name: `P2C ${key} ${suffix}`, location: 'Kano', tenantId },
      });
      id[key] = w.id;
    }
    await prisma.warehouseManagerAssignment.create({
      data: {
        tenantId: tenantA.id,
        warehouseId: id.w1,
        managerId: id.wm,
        assignedBy: id.ta,
      },
    });
    await prisma.warehouseManagerAssignment.create({
      data: {
        tenantId: tenantA.id,
        warehouseId: id.w2,
        managerId: id.wmOther,
        assignedBy: id.ta,
      },
    });
    for (const [key, unitOfMeasure, tenantId, extra] of [
      ['maize', 'METRIC_TON', tenantA.id, {}],
      ['oil', 'LITRE', tenantA.id, { standardDensityKgPerLitre: 0.9 }],
      ['widget', 'UNIT', tenantA.id, {}],
      ['maizeB', 'METRIC_TON', tenantB.id, {}],
    ] as const) {
      const c = await prisma.commodity.create({
        data: {
          name: `P2C ${key} ${suffix}`,
          unitOfMeasure,
          tenantId,
          ...extra,
        },
      });
      id[key] = c.id;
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
      data: { name: `P2C Bank ${suffix}`, status: 'ACTIVE' },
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

    for (const key of [
      'ga',
      'ta',
      'wm',
      'wmOther',
      'client',
      'client2',
      'buyer',
      'fin',
      'clientB',
    ])
      await login(key);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('FLOW-03: a pending withdrawal can be cancelled', () => {
    it('by its client, with the reason, before payment only', async () => {
      const w = await withdrawal();
      const res = await post(`/withdrawals/${w.id}/cancel`, 'client', {
        reason: 'Changed my mind',
      });
      expect(res.status).toBe(200);
      const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      expect([row.status, row.rejectionReason]).toEqual([
        'REJECTED',
        'Changed my mind',
      ]);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: w.id, action: 'withdrawal.cancelled' },
      });
      expect(log.userId).toBe(id.client);

      const paid = await withdrawal();
      await post(`/withdrawals/${paid.id}/confirm-payment`, 'client');
      const late = await post(`/withdrawals/${paid.id}/cancel`, 'client');
      expect([late.status, late.body.code]).toEqual([
        409,
        'WITHDRAWAL_NOT_PENDING_PAYMENT',
      ]);
    });

    it("by the receipt's warehouse manager, not anyone else", async () => {
      const w = await withdrawal();
      const results = await Promise.all([
        post(`/withdrawals/${w.id}/cancel`, 'client2'),
        post(`/withdrawals/${w.id}/cancel`, 'wmOther'),
      ]);
      expect(results.map((r) => r.status)).toEqual([403, 403]);
      expect((await post(`/withdrawals/${w.id}/cancel`, 'wm')).status).toBe(
        200,
      );
    });
  });

  describe('FLOW-04: collateral works from any receipt of the lot', () => {
    it('finds the liens from the liened receipt and from the free one', async () => {
      const { held, free, lien } = await lienedLot('4');
      for (const leaf of [held, free]) {
        const res = await get(`/me/receipts/${leaf.id}/encumbrance`, 'client');
        expect(res.status).toBe(200);
        const body = res.body.responseData;
        expect(body.encumbrance).toMatchObject({
          liened: '4',
          available: '6',
        });
        expect(body.liens.map((l: any) => l.id)).toEqual([lien.id]);
      }
    });

    it("returns the receipt's warehouse and commodity ids", async () => {
      const r = await receipt('client');
      const res = await get(`/receipts/${r.id}`, 'client');
      expect(res.body.responseData).toMatchObject({
        warehouseId: id.w1,
        commodityId: id.maize,
      });
    });

    it('pledges only from an active receipt, up to what it holds', async () => {
      const { held, free } = await lienedLot('4');
      const fromHeld = await post('/me/pledges', 'client', {
        receiptId: held.id,
        financierId: id.org,
        quantity: '1',
      });
      expect(fromHeld.body.code).toBe('RECEIPT_NOT_PLEDGEABLE');
      const tooMuch = await post('/me/pledges', 'client', {
        receiptId: free.id,
        financierId: id.org,
        quantity: '7',
      });
      expect(tooMuch.body.code).toBe('INSUFFICIENT_AVAILABLE_VOLUME');
      const ok = await post('/me/pledges', 'client', {
        receiptId: free.id,
        financierId: id.org,
        quantity: '6',
      });
      expect(ok.status).toBe(201);
    });
  });

  describe('FLOW-05: pledges and liens show in the client views', () => {
    it('lists pledges and release requests as transactions', async () => {
      const { lien } = await lienedLot('3', 'client2');
      const release = await post('/me/release-requests', 'client2', {
        financierId: id.org,
        requestedDate: planned(),
        lines: [{ lienId: lien.id, quantity: '1' }],
      });
      expect(release.status).toBe(201);
      const all = await get('/me/transactions?limit=100', 'client2');
      const types = all.body.responseData.data.map((t: any) => t.type);
      expect(types).toEqual(expect.arrayContaining(['PLEDGE', 'RELEASE']));
      const onlyPledges = await get('/me/transactions?type=PLEDGE', 'client2');
      expect(
        onlyPledges.body.responseData.data.every(
          (t: any) => t.type === 'PLEDGE',
        ),
      ).toBe(true);
      const stats = await get('/me/transactions/stats', 'client2');
      expect(stats.body.responseData.pledges).toBeGreaterThanOrEqual(1);
    });

    it('counts liened goods as stock in the warehouse', async () => {
      const res = await get('/dashboard/commodity-breakdown', 'client2');
      const maize = res.body.responseData.find(
        (c: any) => c.name === `P2C maize ${suffix}`,
      );
      // 10 deposited, 3 of it under lien, 1 of that asked back: all in stock.
      expect(Number(maize.quantity)).toBe(10);
    });
  });

  describe('FLOW-06: the marketplace', () => {
    it('lists open listings with their price, and lets the seller delist', async () => {
      const lot = await receipt('client');
      const listed = await post('/trades', 'client', {
        receiptId: lot.id,
        pricePerUnit: 1500,
      });
      expect(listed.status).toBe(201);
      const tradeId = listed.body.responseData.id;
      const market = await get('/trades/listings', 'buyer');
      expect(market.status).toBe(200);
      const row = market.body.responseData.find((t: any) => t.id === tradeId);
      expect(row).toMatchObject({
        pricePerUnit: 1500,
        totalPrice: 15000,
        seller: { id: id.client },
      });
      expect(row.expiresAt).toBeTruthy();

      const notTheirs = await post(`/trades/${tradeId}/cancel`, 'buyer');
      expect(notTheirs.status).toBe(404);
      const delist = await post(`/trades/${tradeId}/cancel`, 'client');
      expect(delist.status).toBe(200);
      const leaves = await prisma.receipt.findMany({
        where: { rootReceiptId: lot.id, status: 'ACTIVE' },
      });
      expect(leaves.length).toBeGreaterThan(0);
    });

    it('needs a price', async () => {
      const lot = await receipt('client');
      const res = await post('/trades', 'client', { receiptId: lot.id });
      expect(res.status).toBe(400);
    });

    it('closes lapsed listings and refuses to sell them', async () => {
      const lot = await receipt('client');
      const listed = await post('/trades', 'client', {
        receiptId: lot.id,
        pricePerUnit: 100,
      });
      const tradeId = listed.body.responseData.id;
      await prisma.trade.update({
        where: { id: tradeId },
        data: { expiresAt: new Date(Date.now() - 1000) },
      });
      const sale = await post(`/trades/${tradeId}/settle`, 'ta', {
        buyerId: id.buyer,
      });
      expect([sale.status, sale.body.code]).toEqual([409, 'TRADE_NOT_LISTED']);
      const { expired } = await trades.expireListings();
      expect(expired).toBeGreaterThanOrEqual(1);
      const row = await prisma.trade.findUnique({ where: { id: tradeId } });
      expect(row.status).toBe('CANCELLED');
      expect((await recon.verifyHolders(id.tenantA)).failures).toEqual([]);
    });
  });

  describe('FLOW-08: a suspended bank can still release goods (D-3)', () => {
    it('approves a release request while suspended', async () => {
      const { lien } = await lienedLot('2', 'client');
      const req = await post('/me/release-requests', 'client', {
        financierId: id.org,
        requestedDate: planned(),
        lines: [{ lienId: lien.id, quantity: '2' }],
      });
      expect(req.status).toBe(201);
      await post(`/admin/financiers/${id.org}/suspend`, 'ga');
      try {
        const res = await post(
          `/financier/release-requests/${req.body.responseData.id}/approve`,
          'fin',
          { otp: OTP },
        );
        expect(res.status).toBeLessThan(300);
        const after = await prisma.lien.findUnique({ where: { id: lien.id } });
        expect(after.status).toBe('RELEASED');
      } finally {
        await post(`/admin/financiers/${id.org}/reactivate`, 'ga');
      }
    });
  });

  describe('FLOW-09: a global admin can add or recover a tenant admin', () => {
    it('adds another tenant admin, who can sign in', async () => {
      const res = await post(`/admin/tenants/${id.tenantB}/admins`, 'ga', {
        firstName: 'Second',
        lastName: 'Admin',
        email: `second-admin-${suffix}@inbox.e2e.test`,
      });
      expect(res.status).toBe(201);
      // No password comes back: the new admin sets one from the invite
      // (SEC-09).
      const { credentials, invite } = res.body.responseData;
      expect(credentials).toEqual({ email: expect.any(String) });
      expect(invite.sentTo).toMatch(/^s\*\*\*@inbox\.e2e\.test$/);
      const link = new URL(invites.at(-1)!.setPasswordUrl);
      expect(link.searchParams.get('invite')).toBe('1');
      const set = await api()
        .post('/store/v1/auth/reset-password')
        .send({
          token: link.searchParams.get('token'),
          newPassword: 'Sec0ndAdmin!x',
        });
      expect(set.status).toBeLessThan(300);
      const signin = await api()
        .post('/store/v1/auth/login')
        .send({ email: credentials.email, password: 'Sec0ndAdmin!x' });
      expect(signin.body.responseData.user.roles).toEqual(['TENANT_ADMIN']);
    });

    it('sends a reset link and corrects the contact email', async () => {
      const fixed = `fixed-${suffix}@inbox.e2e.test`;
      const change = await patch(`/admin/users/${id.taB}/contact-email`, 'ga', {
        contactEmail: fixed,
      });
      expect(change.body.responseData.contactEmail).toBe(fixed);
      const reset = await post(`/admin/users/${id.taB}/password-reset`, 'ga');
      expect(reset.status).toBe(200);
      // An account never signed in to gets a fresh invite instead (SEC-09).
      const { purpose } = reset.body.responseData;
      const sent = purpose === 'INVITE' ? invites : resetMails;
      expect(sent.at(-1)!.to).toBe(fixed);
      const logs = await prisma.activityLog.findMany({
        where: { entityId: id.taB },
        select: { action: true },
      });
      expect(logs.map((l: any) => l.action)).toEqual(
        expect.arrayContaining([
          'user.contact_email_changed',
          'user.password_reset_sent',
        ]),
      );
      const byTa = await post(`/admin/users/${id.taB}/password-reset`, 'ta');
      expect(byTa.status).toBe(403);
    });
  });

  describe('FLOW-10: the client export', () => {
    it('downloads a real CSV file of every transaction', async () => {
      const res = await get('/me/transactions/export', 'client');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('text/csv');
      expect(res.headers['content-disposition']).toContain('attachment');
      const lines = res.text.trim().split('\r\n');
      expect(lines[0]).toBe(
        'Date,Type,Reference,Status,Commodity,Quantity,Unit,Warehouse,Receipt,Counterparty',
      );
      expect(lines.length).toBeGreaterThan(1);
    });

    it('also serves the admin export as a file', async () => {
      const res = await get('/transactions/export?format=csv', 'ta');
      expect(res.headers['content-type']).toContain('text/csv');
    });
  });

  describe('FLOW-11: fees for every unit, and a coded missing policy', () => {
    it('prices a litre commodity by its density', async () => {
      await post('/admin/storage-fees', 'ta', {
        feeType: 'PER_MT_PER_DAY',
        commodityId: id.oil,
        rate: 100,
        billingFrequency: 'DAILY',
      });
      const oil = await receipt('client', '1000', id.oil);
      const quote = await post('/withdrawals/calculate', 'client', {
        receiptId: oil.id,
        quantity: 1000,
      });
      expect(quote.status).toBe(200);
      // 1,000 L at 0.9 kg/L is 0.9 t, at 100 a day. Deposited 5 days ago
      // to the millisecond, so the part-day counts as a sixth.
      expect(quote.body.responseData.breakdown.storageFee).toBeCloseTo(540);
    });

    it('refuses a per-tonne policy for a unit commodity', async () => {
      const res = await post('/admin/storage-fees', 'ta', {
        feeType: 'PER_MT_PER_MONTH',
        commodityId: id.widget,
        rate: 10,
        billingFrequency: 'MONTHLY',
      });
      expect([res.status, res.body.code]).toEqual([
        400,
        'FEE_POLICY_UNIT_MISMATCH',
      ]);
    });

    it('says so when no policy covers the goods', async () => {
      const r = await receipt('clientB', '5', id.maizeB, id.tenantB, id.wB);
      const quote = await post('/withdrawals/calculate', 'clientB', {
        receiptId: r.id,
        quantity: 1,
      });
      expect([quote.status, quote.body.code]).toEqual([
        400,
        'STORAGE_FEE_POLICY_MISSING',
      ]);
    });
  });

  describe('FLOW-14: edits apply what they show', () => {
    it("refuses a manager's warehouses on the edit form", async () => {
      const res = await patch(`/admin/managers/${id.wm}`, 'ta', {
        warehouseIds: [id.w2],
      });
      expect(res.status).toBe(400);
      expect(JSON.stringify(res.body)).toContain('assign-warehouses');
    });

    it("merges a client's documents by id instead of replacing them", async () => {
      const kept = await prisma.clientDocument.create({
        data: {
          tenantId: id.tenantA,
          clientProfileId: id.clientProfile,
          type: 'CERTIFICATE_OF_INCORPORATION',
          scope: 'COMPANY',
          url: 'https://legacy.example/cac.pdf',
        },
      });
      const upload = await as(
        api().post('/store/v1/storage/upload?kind=CLIENT_DOCUMENT'),
        'wm',
      ).attach('file', Buffer.from('%PDF-1.4\n'), {
        filename: 'tin.pdf',
        contentType: 'application/pdf',
      });
      const added = await patch(`/manager/clients/${id.client}`, 'wm', {
        documents: [
          {
            type: 'TIN_CERTIFICATE',
            scope: 'COMPANY',
            url: upload.body.responseData.url,
          },
        ],
      });
      expect(added.status).toBe(200);
      let docs = await prisma.clientDocument.findMany({
        where: { clientProfileId: id.clientProfile },
      });
      expect(docs.map((d: any) => d.id)).toContain(kept.id);
      expect(docs).toHaveLength(2);

      const removed = await patch(`/manager/clients/${id.client}`, 'wm', {
        documents: [{ id: kept.id, remove: true }],
      });
      expect(removed.status).toBe(200);
      docs = await prisma.clientDocument.findMany({
        where: { clientProfileId: id.clientProfile },
      });
      expect(docs.map((d: any) => d.id)).not.toContain(kept.id);

      const unknown = await patch(`/manager/clients/${id.client}`, 'wm', {
        documents: [{ id: randomUUID(), fileName: 'x' }],
      });
      expect(unknown.status).toBe(400);
    });
  });
});
