/**
 * Phase 2 regression suite, batch 2D (docs/backend-go-live-plan.md §5.3):
 * sign-in codes and the desk session (AUTH-02/03), transaction and
 * breakdown fields (API-06/08), the global admin across tenants (SCOPE-01…03,
 * decision D-7), reference prices (MT-01), where clients pay (FEAT-02),
 * exact money (DATA-01), fees (FEE-02/03, decisions D-5 and D-6), and
 * actors on every decision (AUD-01).
 *
 * Boots the real application against a disposable Postgres and Redis, like
 * the other phase suites, and only runs when E2E_DATABASE_URL points at
 * localhost (see phase0-security.e2e-spec.ts for the commands).
 *
 * PIN and OTP checks are stubbed, except the desk's PIN: batch 2B's suite
 * covers them.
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
const OTP = '123456';
const DAY = 86_400_000;

/** Today's UTC midnight, plus `days`. */
const utcDay = (days = 0) => {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) +
      days * DAY,
  );
};
const ymd = (d: Date) => d.toISOString().slice(0, 10);

suite('Phase 2D (e2e)', () => {
  let app: INestApplication;
  let uploadDir: string | undefined;
  let prisma: any;
  let pledges: any;
  let trades: any;
  let recon: any;
  let ledger: any;
  const id: Record<string, string> = {};
  const roleId: Record<string, string> = {};
  const token: Record<string, string> = {};
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, who: string) =>
    req.set('Authorization', `Bearer ${token[who]}`);
  const post = (path: string, who: string, body: object = {}) =>
    as(api().post(`/store/v1${path}`), who).send(body);
  const put = (path: string, who: string, body: object = {}) =>
    as(api().put(`/store/v1${path}`), who).send(body);
  const patch = (path: string, who: string, body: object) =>
    as(api().patch(`/store/v1${path}`), who).send(body);
  const del = (path: string, who: string) =>
    as(api().delete(`/store/v1${path}`), who);
  const get = (path: string, who: string) =>
    as(api().get(`/store/v1${path}`), who);
  const emailOf = (key: string) => `${key.toLowerCase()}-${suffix}@e2e.test`;
  const data = (res: request.Response) => res.body.responseData;

  /** Notifications and other after-commit work land shortly after a reply. */
  async function eventually<T>(read: () => Promise<T | null | undefined>) {
    for (let i = 0; i < 40; i++) {
      const value = await read();
      if (value) return value;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('never happened');
  }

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
    await prisma.clientProfile.create({
      data: {
        userId: id[key],
        tenantId,
        clientCode: `CLT-P2D-${suffix}-${++seq}`,
      },
    });
  }

  const signIn = (email: string, password = PASSWORD) =>
    api().post('/store/v1/auth/login').send({ email, password });

  async function login(key: string) {
    const res = await signIn(emailOf(key));
    expect(res.status).toBeLessThan(300);
    token[key] = data(res).access_token;
  }

  async function receipt(
    owner: string,
    opts: {
      quantity?: string;
      commodityId?: string;
      tenantId?: string;
      warehouseId?: string;
      depositedAt?: Date;
      status?: string;
    } = {},
  ) {
    const rid = randomUUID();
    const pending = opts.status === 'PENDING_APPROVAL';
    return prisma.receipt.create({
      data: {
        id: rid,
        receiptNumber: `WR-P2D-${suffix}-${++seq}`,
        status: opts.status ?? 'ACTIVE',
        approvalStatus: pending ? 'PENDING' : 'APPROVED',
        tenantId: opts.tenantId ?? id.tenantA,
        commodityId: opts.commodityId ?? id.maize,
        warehouseId: opts.warehouseId ?? id.w1,
        clientId: id[owner],
        quantity: opts.quantity ?? '10',
        rootReceiptId: rid,
        sourceTxnType: 'DEPOSIT',
        dateOfDeposit: opts.depositedAt ?? new Date(Date.now() - 5 * DAY),
      },
    });
  }

  async function upload(who: string, kind: string) {
    const res = await as(
      api().post(`/store/v1/storage/upload?kind=${kind}`),
      who,
    ).attach('file', Buffer.from('%PDF-1.4\n%e2e\n'), {
      filename: 'doc.pdf',
      contentType: 'application/pdf',
    });
    expect(res.status).toBe(201);
    return data(res).url as string;
  }

  /** A client withdrawal over HTTP; the plannedDate defaults to tomorrow. */
  async function withdrawalOf(
    owner = 'client',
    body: Record<string, unknown> = {},
    receiptOpts: Parameters<typeof receipt>[1] = {},
  ) {
    const r = await receipt(owner, receiptOpts);
    const res = await post('/withdrawals', owner, {
      receiptId: r.id,
      quantity: 2,
      plannedDate: ymd(utcDay(1)),
      ...body,
    });
    expect(res.status).toBe(201);
    return { receipt: r, ...data(res) };
  }

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET: `e2e-${'d'.repeat(60)}`,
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
    const { PledgesService } =
      require('../src/pledges/pledges.service') as typeof import('../src/pledges/pledges.service');
    const { TradesService } =
      require('../src/trades/trades.service') as typeof import('../src/trades/trades.service');
    const { InventoryReconService } =
      require('../src/inventory/inventory.recon') as typeof import('../src/inventory/inventory.recon');
    const { InventoryLedgerService } =
      require('../src/inventory/inventory-ledger.service') as typeof import('../src/inventory/inventory-ledger.service');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const noop = async () => undefined;
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailService)
      .useValue({
        sendTransactionOtpEmail: noop,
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
    const security = app.get(SecurityService);
    jest.spyOn(security, 'verifyOtp').mockResolvedValue(null as never);
    jest.spyOn(security, 'verifyTransactionAuth').mockResolvedValue(null);
    pledges = app.get(PledgesService);
    trades = app.get(TradesService);
    recon = app.get(InventoryReconService);
    ledger = app.get(InventoryLedgerService);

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
    for (const [key, extra] of [
      ['tenantA', { type: 'INTERNAL' }],
      ['tenantB', {}],
      ['tenantC', {}],
    ] as const) {
      const t = await prisma.tenant.create({
        data: {
          name: `P2D ${key} ${suffix}`,
          slug: `p2d-${key.toLowerCase()}-${suffix}`,
          ...extra,
        },
      });
      id[key] = t.id;
    }
    await user('ga', ['GLOBAL_ADMIN'], id.tenantA);
    await user('ta', ['TENANT_ADMIN'], id.tenantA);
    await user('wm', ['WAREHOUSE_MANAGER'], id.tenantA, {
      transactionPinHash: await bcrypt.hash('4321', 4),
    });
    await client('client', id.tenantA);
    await client('buyer', id.tenantA);
    await client('disabled', id.tenantA);
    await prisma.user.update({
      where: { id: id.disabled },
      data: { status: 'INACTIVE' },
    });
    await user('taB', ['TENANT_ADMIN'], id.tenantB);
    await user('wmB', ['WAREHOUSE_MANAGER'], id.tenantB);
    await client('clientB', id.tenantB);
    await user('taC', ['TENANT_ADMIN'], id.tenantC);
    await client('clientC', id.tenantC);

    const deskHash = await bcrypt.hash(DESK_PASSWORD, 4);
    for (const [key, tenantId, extra] of [
      [
        'w1',
        id.tenantA,
        {
          email: `w1-${suffix}@desk.e2e.test`,
          passwordHash: deskHash,
          mustChangePassword: false,
        },
      ],
      ['w2', id.tenantA, {}],
      ['wB', id.tenantB, {}],
      ['wC', id.tenantC, {}],
    ] as const) {
      const w = await prisma.warehouse.create({
        data: {
          name: `P2D ${key} ${suffix}`,
          location: 'Kano',
          tenantId,
          ...extra,
        },
      });
      id[key] = w.id;
    }
    for (const [manager, warehouse, tenantId, by] of [
      ['wm', 'w1', id.tenantA, 'ta'],
      ['wmB', 'wB', id.tenantB, 'taB'],
    ]) {
      await prisma.warehouseManagerAssignment.create({
        data: {
          tenantId,
          warehouseId: id[warehouse],
          managerId: id[manager],
          assignedBy: id[by],
        },
      });
    }
    for (const [key, tenantId] of [
      ['maize', id.tenantA],
      ['soy', id.tenantA],
      ['maizeB', id.tenantB],
      ['maizeC', id.tenantC],
    ]) {
      const c = await prisma.commodity.create({
        data: {
          name: `P2D ${key} ${suffix}`,
          unitOfMeasure: 'METRIC_TON',
          tenantId,
        },
      });
      id[key] = c.id;
    }
    // Tenant B can take deposits of maize at wB, once it prices them.
    await prisma.warehouseCommodity.create({
      data: {
        tenantId: id.tenantB,
        warehouseId: id.wB,
        commodityId: id.maizeB,
        storageFeePerUnit: 0,
      },
    });
    const moisture = await prisma.gradingParameter.create({
      data: {
        tenantId: id.tenantB,
        commodityId: id.maizeB,
        name: 'Moisture',
        unit: '%',
        thresholds: { 'Grade 1': 12, 'Grade 2': 14, 'Grade 3': 16 },
      },
    });
    id.moisture = moisture.id;
    await prisma.clientWarehouseAttachment.create({
      data: {
        tenantId: id.tenantB,
        clientId: id.clientB,
        warehouseId: id.wB,
        attachedById: id.wmB,
      },
    });
    // Tenant A: per tonne-day at 100, 2 days' grace, 10% late penalty.
    const policy = await prisma.storageFeePolicy.create({
      data: {
        tenantId: id.tenantA,
        feeType: 'PER_MT_PER_DAY',
        rate: 100,
        billingFrequency: 'DAILY',
        gracePeriodDays: 2,
        latePenaltyPct: 10,
      },
    });
    id.policy = policy.id;
    const org = await prisma.financierOrg.create({
      data: { name: `P2D Bank ${suffix}`, status: 'ACTIVE' },
    });
    id.org = org.id;
    await user('fin', ['FINANCIER'], id.tenantA, { financierOrgId: org.id });
    await prisma.warehouseLink.create({
      data: {
        tenantId: id.tenantA,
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
      'client',
      'buyer',
      'fin',
      'taB',
      'wmB',
      'clientB',
      'taC',
    ])
      await login(key);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('AUTH-02: sign-in answers', () => {
    it('matches the email however it is typed', async () => {
      const res = await signIn(`  ${emailOf('client').toUpperCase()} `);
      expect(res.status).toBeLessThan(300);
      expect(data(res).user.id).toBe(id.client);
    });

    it('401 for wrong credentials, 403 with a code for a blocked account', async () => {
      const wrong = await signIn(emailOf('client'), 'Wr0ngPassword');
      const unknown = await signIn(`nobody-${suffix}@e2e.test`);
      const disabled = await signIn(emailOf('disabled'));
      expect([wrong.status, unknown.status]).toEqual([401, 401]);
      expect([disabled.status, disabled.body.code]).toEqual([
        403,
        'USER_INACTIVE',
      ]);
    });
  });

  describe('AUTH-03: a desk session names its warehouse', () => {
    it('in /users/me and /auth/me; a personal session names none', async () => {
      const desk = await api()
        .post('/store/v1/auth/warehouse-login')
        .send({ email: `W1-${suffix}@desk.e2e.test`, password: DESK_PASSWORD });
      expect(desk.status).toBeLessThan(300);
      const session = await api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({
          selectToken: data(desk).selectToken,
          managerId: id.wm,
          pin: '4321',
        });
      expect(session.status).toBeLessThan(300);
      token.desk = data(session).access_token;

      const me = data(await get('/users/me', 'desk'));
      expect(me).toMatchObject({
        id: id.wm,
        tenantId: id.tenantA,
        warehouseId: id.w1,
        warehouse: { id: id.w1, name: `P2D w1 ${suffix}` },
      });
      expect(data(await get('/auth/me', 'desk')).warehouseId).toBe(id.w1);

      const personal = data(await get('/users/me', 'wm'));
      expect(personal).toMatchObject({
        tenantId: id.tenantA,
        warehouseId: null,
        warehouse: null,
      });
    });
  });

  describe('API-06 / API-08: rows name their warehouse and unit', () => {
    it('every transaction row, for staff and for the client', async () => {
      await withdrawalOf();
      const listed = await receipt('client');
      await trades.createTrade(
        id.tenantA,
        { receiptId: listed.id, pricePerUnit: 5 },
        id.client,
      );
      const staff = data(await get('/admin/transactions?limit=200', 'ta'));
      const types = new Set(staff.data.map((r: any) => r.type));
      expect([...types].sort()).toEqual(
        expect.arrayContaining(['DEPOSIT', 'TRADE', 'WITHDRAWAL']),
      );
      for (const row of staff.data) {
        expect(row).toMatchObject({
          warehouseName: expect.stringContaining('P2D w'),
          unit: 'METRIC_TON',
          commodityId: expect.any(String),
        });
        expect(typeof row.quantity).toBe('number');
      }
      const mine = data(await get('/me/transactions?limit=100', 'client'));
      expect(mine.data.length).toBeGreaterThan(0);
      for (const row of mine.data) {
        expect(row).toMatchObject({
          warehouseName: expect.stringContaining('P2D w'),
          commodityId: expect.any(String),
        });
      }
    });

    it('commodity breakdown rows carry the commodity and its unit', async () => {
      const rows = data(await get('/dashboard/commodity-breakdown', 'client'));
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(row).toEqual({
          commodityId: expect.any(String),
          name: expect.any(String),
          quantity: expect.anything(),
          unit: 'METRIC_TON',
        });
      }
    });

    it('the staff exports have every row, not the first 200', async () => {
      await prisma.receipt.createMany({
        data: Array.from({ length: 205 }, () => {
          const rid = randomUUID();
          return {
            id: rid,
            receiptNumber: `WR-P2D-${suffix}-${++seq}`,
            status: 'ACTIVE',
            approvalStatus: 'APPROVED',
            tenantId: id.tenantC,
            commodityId: id.maizeC,
            warehouseId: id.wC,
            clientId: id.clientC,
            quantity: '1',
            rootReceiptId: rid,
            sourceTxnType: 'DEPOSIT',
            dateOfDeposit: new Date(),
          };
        }),
      });
      for (const path of [
        '/transactions/export?format=csv',
        '/admin/transactions/export?format=csv',
      ]) {
        const res = await get(path, 'taC');
        expect(res.status).toBe(200);
        const lines = res.text.trim().split(/\r?\n/);
        expect(lines[0]).toContain('unit,warehouseName');
        expect(lines).toHaveLength(206);
      }
    });
  });

  describe('SCOPE-02: a bank works with every organisation', () => {
    it("sees and onboards another tenant's warehouse, approved by that tenant", async () => {
      const available = data(
        await get('/financier/warehouses/available', 'fin'),
      );
      expect(available).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: id.wB,
            tenantId: id.tenantB,
            tenantName: `P2D tenantB ${suffix}`,
          }),
        ]),
      );
      const agreement = await upload('fin', 'AGREEMENT_DOC');
      const onboard = await post(
        `/financier/warehouses/${id.wB}/onboard`,
        'fin',
        {
          agreementDocUrl: agreement,
        },
      );
      expect(onboard.status).toBe(201);
      id.linkB = data(onboard).id;
      const link = await prisma.warehouseLink.findUnique({
        where: { id: id.linkB },
      });
      expect(link.tenantId).toBe(id.tenantB);

      const queue = (who: string) =>
        get('/admin/warehouse-links?status=PENDING', who).then((r) =>
          data(r).items.map((i: any) => i.id),
        );
      expect(await queue('ta')).not.toContain(id.linkB);
      expect(await queue('taB')).toContain(id.linkB);
      expect(
        (await post(`/admin/warehouse-links/${id.linkB}/approve`, 'taB'))
          .status,
      ).toBe(200);

      const mine = data(await get('/financier/warehouses', 'fin')).items;
      expect(mine.find((l: any) => l.id === id.linkB)).toMatchObject({
        status: 'ACTIVE',
        warehouse: { id: id.wB, tenantName: `P2D tenantB ${suffix}` },
      });
      const picker = data(
        await get(`/me/financiers?warehouseId=${id.wB}`, 'clientB'),
      );
      expect(JSON.stringify(picker)).toContain(id.org);
    });
  });

  describe('SCOPE-01 / SCOPE-03: the global admin across tenants', () => {
    it('finds a lien in any tenant and force-releases it there', async () => {
      const lot = await receipt('clientB', {
        tenantId: id.tenantB,
        warehouseId: id.wB,
        commodityId: id.maizeB,
      });
      const pledge = await pledges.createPledge(id.clientB, {
        receiptId: lot.id,
        financierId: id.org,
        quantity: '4',
      });
      await pledges.acceptPledge(id.fin, pledge.id, { otp: OTP });
      const lien = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: pledge.id },
      });

      const found = data(
        await get(`/admin/liens?search=${lot.receiptNumber}`, 'ga'),
      );
      expect(found.total).toBe(1);
      expect(found.items[0]).toMatchObject({
        id: lien.id,
        status: 'ACTIVE',
        quantity: '4',
        unit: 'METRIC_TON',
        receiptNumber: expect.stringContaining('WR-P2D'),
        client: { id: id.clientB, name: 'clientB E2E' },
        financierOrg: { id: id.org },
        tenant: { id: id.tenantB, name: `P2D tenantB ${suffix}` },
      });
      const filtered = data(
        await get(
          `/admin/liens?tenantId=${id.tenantB}&status=ACTIVE&financierOrgId=${id.org}`,
          'ga',
        ),
      );
      expect(filtered.items.map((i: any) => i.id)).toContain(lien.id);
      const detail = data(await get(`/admin/liens/${lien.id}`, 'ga'));
      expect(detail).toMatchObject({
        tenant: { id: id.tenantB },
        warehouse: { id: id.wB },
        forceRelease: null,
      });
      expect((await get('/admin/liens', 'ta')).status).toBe(403);

      const courtOrder = await upload('ga', 'COURT_ORDER');
      const res = await post(`/admin/liens/${lien.id}/force-release`, 'ga', {
        reason: 'Court order 12/2026',
        courtOrderDocUrl: courtOrder,
      });
      expect(res.status).toBe(200);
      expect(data(res).status).toBe('FORCE_RELEASED');
      const audit = await prisma.forceRelease.findUnique({
        where: { lienId: lien.id },
      });
      expect(audit.tenantId).toBe(id.tenantB);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: lien.id, action: 'lien.force_released' },
      });
      expect([log.tenantId, log.userId]).toEqual([id.tenantB, id.ga]);
      const leaves = await prisma.receipt.findMany({
        where: { rootReceiptId: lot.id, isParent: false },
      });
      expect(leaves.every((l: any) => l.status === 'ACTIVE')).toBe(true);
      expect((await recon.reconcileRoot(lot.id)).balanced).toBe(true);
      expect((await recon.verifyHolders(id.tenantB)).failures).toEqual([]);
    });

    it("reads every tenant's bank links but decides none (D-7)", async () => {
      const all = data(await get('/admin/warehouse-links', 'ga')).items;
      expect(all.find((l: any) => l.id === id.linkB)).toMatchObject({
        warehouse: { tenantId: id.tenantB },
      });
      const agreement = await upload('fin', 'AGREEMENT_DOC');
      const pending = data(
        await post(`/financier/warehouses/${id.w2}/onboard`, 'fin', {
          agreementDocUrl: agreement,
        }),
      );
      const tried = await post(
        `/admin/warehouse-links/${pending.id}/approve`,
        'ga',
      );
      expect(tried.status).toBe(403);
    });

    it("no longer operates an organisation's goods (D-7)", async () => {
      const w = await withdrawalOf();
      await post(`/withdrawals/${w.id}/confirm-payment`, 'client');
      const results = await Promise.all([
        post(`/withdrawals/${w.id}/approve`, 'ga'),
        post('/admin/storage-fees', 'ga', {
          feeType: 'FLAT_RATE',
          rate: 1,
          billingFrequency: 'MONTHLY',
        }),
        get('/admin/receipts', 'ga'),
        get('/manager/clients', 'ga'),
      ]);
      expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403]);
      // The shared reads give a global admin no organisation's records.
      expect(data(await get('/receipts', 'ga')).data).toEqual([]);
    });
  });

  describe('MT-01: reference prices', () => {
    it("are set in the commodity's own unit, from now on, and value pledges", async () => {
      const wrongUnit = await put('/admin/reference-prices', 'ta', {
        commodityId: id.maize,
        pricePerUnit: 450000,
        unit: 'KILOGRAM',
      });
      expect([
        wrongUnit.status,
        wrongUnit.body.code,
        wrongUnit.body.expectedUnit,
      ]).toEqual([400, 'PRICE_UNIT_MISMATCH', 'METRIC_TON']);
      const backdated = await put('/admin/reference-prices', 'ta', {
        commodityId: id.maize,
        pricePerUnit: 450000,
        unit: 'METRIC_TON',
        effectiveFrom: ymd(utcDay(-3)),
      });
      expect([backdated.status, backdated.body.code]).toEqual([
        400,
        'PRICE_DATE_IN_PAST',
      ]);
      expect(
        (
          await put('/admin/reference-prices', 'wm', {
            commodityId: id.maize,
            pricePerUnit: 1,
            unit: 'METRIC_TON',
          })
        ).status,
      ).toBe(403);

      const set = await put('/admin/reference-prices', 'ta', {
        commodityId: id.maize,
        pricePerUnit: 450000,
        unit: 'METRIC_TON',
      });
      expect(set.status).toBe(200);
      expect(data(set)).toMatchObject({
        pricePerUnit: '450000.00',
        unit: 'METRIC_TON',
        currency: 'NGN',
        setBy: { id: id.ta },
      });
      const list = data(await get('/admin/reference-prices', 'ta'));
      const byId = new Map(list.items.map((i: any) => [i.commodityId, i]));
      expect((byId.get(id.maize) as any).current.pricePerUnit).toBe(
        '450000.00',
      );
      expect((byId.get(id.soy) as any).current).toBeNull();
      expect(list.unpriced).toBeGreaterThanOrEqual(1);
      const history = data(
        await get(`/admin/reference-prices?commodityId=${id.maize}`, 'ta'),
      );
      expect(history.current.pricePerUnit).toBe('450000.00');
      const log = await prisma.activityLog.findFirst({
        where: { entityId: id.maize, action: 'reference_price.set' },
      });
      expect(log.userId).toBe(id.ta);

      const lot = await receipt('client');
      const pledge = await pledges.createPledge(id.client, {
        receiptId: lot.id,
        financierId: id.org,
        quantity: '2',
      });
      const row = await prisma.pledge.findUnique({ where: { id: pledge.id } });
      expect(row.valuationAtPledge.toString()).toBe('900000');
    });

    it('the overview says how many liens have no price', async () => {
      const overview = data(await get('/admin/overview', 'ga'));
      expect(typeof overview.collateral.unpricedLiens).toBe('number');
    });
  });

  describe('FEAT-02: where clients pay', () => {
    const tenantAccount = {
      bankName: 'Zenith Bank',
      accountNumber: '0123456789',
      accountName: 'P2D Warehousing',
    };
    const w1Account = {
      bankName: 'GTBank',
      accountNumber: '9876543210',
      accountName: 'P2D Warehouse One',
      instructions: 'Use your withdrawal reference',
    };

    it('the tenant admin sets the account and handling fee; withdrawals show them', async () => {
      const bad = await put('/admin/payment-settings', 'ta', {
        destination: { ...tenantAccount, accountNumber: '12345' },
      });
      expect(bad.status).toBe(400);
      const saved = await put('/admin/payment-settings', 'ta', {
        handlingFee: 2500,
        destination: tenantAccount,
      });
      expect(saved.status).toBe(200);
      expect(data(saved)).toMatchObject({
        handlingFee: '2500.00',
        destination: { ...tenantAccount, instructions: null },
      });
      expect(
        (
          await put(
            `/admin/payment-settings/warehouses/${id.w1}`,
            'ta',
            w1Account,
          )
        ).status,
      ).toBe(200);

      const fromW1 = await withdrawalOf();
      expect(fromW1.paymentDestination).toEqual(w1Account);
      expect(fromW1.handlingFee).toBe(2500);
      const fromW2 = await withdrawalOf('client', {}, { warehouseId: id.w2 });
      expect(fromW2.paymentDestination).toEqual({
        ...tenantAccount,
        instructions: null,
      });
      const detail = data(await get(`/withdrawals/${fromW1.id}`, 'client'));
      expect(detail.paymentDestination).toEqual(w1Account);

      expect(
        (await del(`/admin/payment-settings/warehouses/${id.w1}`, 'ta')).status,
      ).toBe(200);
      const after = data(await get(`/withdrawals/${fromW1.id}`, 'client'));
      expect(after.paymentDestination.accountNumber).toBe('0123456789');

      const logs = await prisma.activityLog.findMany({
        where: {
          tenantId: id.tenantA,
          action: {
            in: [
              'payment_settings.updated',
              'warehouse.payment_account_set',
              'warehouse.payment_account_removed',
            ],
          },
        },
      });
      expect(logs.map((l: any) => l.userId)).toEqual([id.ta, id.ta, id.ta]);
      await eventually(() =>
        prisma.notification.findFirst({
          where: { userId: id.ta, type: 'PAYMENT_ACCOUNT_CHANGED' },
        }),
      );
    });
  });

  describe('DATA-01: money and quantities are exact', () => {
    it('stores exact decimals and still sends numbers', async () => {
      const columns = await prisma.$queryRaw`
        SELECT table_name::text AS t, column_name::text AS c, data_type::text AS type
        FROM information_schema.columns
        WHERE table_name IN ('withdrawals', 'trades', 'loans')
          AND column_name IN ('quantity', 'total_fee', 'total_price', 'amount')`;
      expect(columns.every((c: any) => c.type === 'numeric')).toBe(true);

      const lot = await receipt('client', { quantity: '3' });
      const listing = await trades.createTrade(
        id.tenantA,
        { receiptId: lot.id, pricePerUnit: 0.1 },
        id.client,
      );
      expect(listing.totalPrice).toBe(0.3);
      const row = await prisma.trade.findUnique({ where: { id: listing.id } });
      expect(row.totalPrice.toString()).toBe('0.3');

      const w = await withdrawalOf('client', { quantity: 0.1 });
      expect(w.quantity).toBe(0.1);
      const stored = await prisma.withdrawal.findUnique({
        where: { id: w.id },
      });
      expect(stored.quantity.toString()).toBe('0.1');
      const detail = data(await get(`/withdrawals/${w.id}`, 'client'));
      expect([typeof detail.quantity, typeof detail.totalFee]).toEqual([
        'number',
        'number',
      ]);
    });
  });

  describe('FEE-02 / FEE-03: fees', () => {
    let lateOne: any;

    it('makes grace days free and covers storage through the planned day', async () => {
      const handling = Number(
        (await prisma.tenant.findUnique({ where: { id: id.tenantA } }))
          .withdrawalHandlingFee,
      );
      // Deposited 5 days ago at midnight; planned for tomorrow, so the fee
      // covers 7 days, 2 of them free: 5 × 2 t × 100.
      const w = await withdrawalOf(
        'client',
        {},
        { quantity: '2', depositedAt: utcDay(-5) },
      );
      expect([w.storageFee, w.fee]).toEqual([1000, 1000 + handling]);
      expect(w.feeThrough).toBe(utcDay(2).toISOString());
      const quote = data(
        await post('/withdrawals/calculate', 'client', {
          receiptId: w.receipt.id,
          quantity: 2,
          plannedDate: ymd(utcDay(1)),
        }),
      );
      expect(quote.totalFee).toBe(w.fee);
      const past = await post('/withdrawals', 'client', {
        receiptId: w.receipt.id,
        quantity: 1,
        plannedDate: ymd(utcDay(-3)),
      });
      expect(past.status).toBe(400);
      lateOne = w;
    });

    it('records the payment and keeps its fee; collecting late adds the late fee', async () => {
      const w = lateOne;
      const paid = await post(`/withdrawals/${w.id}/confirm-payment`, 'client');
      expect(paid.status).toBe(200);
      expect(data(paid)).toMatchObject({
        paidAmount: w.fee,
        feeLockedThrough: utcDay(2).toISOString(),
      });
      let row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      expect([row.paymentConfirmedById, row.paidAt]).toEqual([
        id.client,
        expect.any(Date),
      ]);
      // The policy changes after payment: the paid fee stands.
      await prisma.storageFeePolicy.update({
        where: { id: id.policy },
        data: { rate: 999 },
      });
      try {
        expect((await post(`/withdrawals/${w.id}/approve`, 'ta')).status).toBe(
          200,
        );
        // Collected later than paid for: the fee covered storage to 2 days
        // ago; now it's 4 billable days instead of 1, at the quoted 100,
        // plus 10%.
        await prisma.withdrawal.update({
          where: { id: w.id },
          data: { feeLockedThrough: utcDay(-2) },
        });
        const quote = data(
          await get(`/withdrawals/${w.id}/fee-quote`, 'client'),
        );
        expect(quote.delta).toBe(660);
        const dispatched = await post(
          `/manager/withdrawals/${w.id}/dispatch`,
          'wm',
        );
        expect(dispatched.status).toBeLessThan(300);
        expect(data(dispatched).finalFees).toMatchObject({
          totalFee: w.fee,
          paidAmount: w.fee,
          lateFee: 660,
        });
      } finally {
        await prisma.storageFeePolicy.update({
          where: { id: id.policy },
          data: { rate: 100 },
        });
      }
      row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      expect([
        row.status,
        row.totalFee.toNumber(),
        row.lateFee.toString(),
        row.dispatchedById,
      ]).toEqual(['COMPLETED', w.fee, '660', id.wm]);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: w.id, action: 'withdrawal.dispatched' },
      });
      expect([log.userId, log.metadata.lateFee]).toEqual([id.wm, '660.00']);
      // The detail says the fee is billed, not estimated (FE-13).
      const detail = data(await get(`/manager/withdrawals/${w.id}`, 'wm'));
      expect(detail.feesBilledAt).toBe(row.dispatchedAt.toISOString());
    });

    it('takes a deposit only when a fee policy can price it (D-5)', async () => {
      const deposit = () =>
        post('/manager/deposits', 'wmB', {
          clientId: id.clientB,
          commodityId: id.maizeB,
          warehouseId: id.wB,
          quantity: 5,
          measurements: { [id.moisture]: 11 },
        });
      const none = await deposit();
      expect([none.status, none.body.code]).toEqual([
        400,
        'STORAGE_FEE_POLICY_MISSING',
      ]);
      const policy = await prisma.storageFeePolicy.create({
        data: {
          tenantId: id.tenantB,
          feeType: 'PER_BAG_PER_WEEK',
          rate: 50,
          billingFrequency: 'WEEKLY',
          gracePeriodDays: 0,
          latePenaltyPct: 0,
        },
      });
      const unpriceable = await deposit();
      expect([unpriceable.status, unpriceable.body.code]).toEqual([
        400,
        'FEE_POLICY_UNIT_MISMATCH',
      ]);
      await prisma.storageFeePolicy.update({
        where: { id: policy.id },
        data: { feeType: 'PER_MT_PER_DAY' },
      });
      expect((await deposit()).status).toBe(201);
    });
  });

  describe('AUD-01: who did it, written with it', () => {
    it('withdrawal decisions keep their actors and reasons', async () => {
      const w = await withdrawalOf();
      await post(`/withdrawals/${w.id}/confirm-payment`, 'client');
      const rejected = await post(`/withdrawals/${w.id}/reject`, 'ta', {
        reason: 'Stock recount',
      });
      expect(rejected.status).toBe(200);
      const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      expect([row.rejectedById, row.rejectionReason]).toEqual([
        id.ta,
        'Stock recount',
      ]);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: w.id, action: 'withdrawal.rejected' },
      });
      expect(log.userId).toBe(id.ta);
      const told: any = await eventually(() =>
        prisma.notification.findFirst({
          where: { relatedEntityId: w.id, type: 'WITHDRAWAL_REJECTED' },
        }),
      );
      expect(told.body).toContain('Stock recount');

      const lot = await receipt('client');
      const onBehalf = await post(
        `/manager/clients/${id.client}/withdrawals`,
        'wm',
        { receiptId: lot.id, quantity: 1, plannedDate: ymd(utcDay(1)) },
      );
      expect(onBehalf.status).toBe(201);
      const filed = await prisma.withdrawal.findUnique({
        where: { id: data(onBehalf).id },
      });
      expect(filed.createdById).toBe(id.wm);
      const detail = data(await get(`/withdrawals/${filed.id}`, 'client'));
      expect(detail.actors.createdBy).toEqual({
        id: id.wm,
        name: 'wm E2E',
      });
    });

    it('onboarding and suspending name the global admin', async () => {
      const tenant = await post('/admin/tenants', 'ga', {
        name: `P2D Onboarded ${suffix}`,
        firstAdmin: {
          firstName: 'First',
          lastName: 'Admin',
          email: `first-${suffix}@e2e.test`,
        },
      });
      expect(tenant.status).toBe(201);
      const tenantId = data(tenant).tenant.id;
      expect(
        (
          await post(`/admin/tenants/${tenantId}/suspend`, 'ga', {
            reason: 'Unpaid',
          })
        ).status,
      ).toBe(200);
      const bank = await post('/admin/financiers', 'ga', {
        name: `P2D New Bank ${suffix}`,
        firstUser: {
          firstName: 'Bank',
          lastName: 'User',
          email: `bank-${suffix}@e2e.test`,
        },
      });
      expect(bank.status).toBe(201);
      // The first person's id, for "Send link again" (the FE, 8 November).
      for (const res of [tenant, bank]) {
        const { userId, email } = data(res).credentials;
        const first = await prisma.user.findUnique({ where: { id: userId } });
        expect(first.email).toBe(email);
      }
      const logs = await prisma.activityLog.findMany({
        where: {
          OR: [
            { entityId: tenantId },
            { entityId: data(bank).financierOrg.id },
          ],
          action: {
            in: ['tenant.created', 'tenant.suspended', 'financier.created'],
          },
        },
      });
      expect(logs.map((l: any) => [l.action, l.userId]).sort()).toEqual([
        ['financier.created', id.ga],
        ['tenant.created', id.ga],
        ['tenant.suspended', id.ga],
      ]);
    });

    it("a manager's change to a client's bank details is logged and told to the client", async () => {
      const res = await patch(`/manager/clients/${id.client}`, 'wm', {
        bankName: 'Access Bank',
        bankAccountNumber: '1112223334',
      });
      expect(res.status).toBe(200);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: id.client, action: 'client.updated' },
        orderBy: { createdAt: 'desc' },
      });
      expect(log.userId).toBe(id.wm);
      expect(log.metadata.bankDetails).toMatchObject({
        fields: ['bankAccountNumber', 'bankName'],
        accountNumber: { from: null, to: '…3334' },
      });
      await eventually(() =>
        prisma.notification.findFirst({
          where: { userId: id.client, type: 'BANK_DETAILS_CHANGED' },
        }),
      );
    });

    it('deposit approvals keep their notes; bank decisions are logged', async () => {
      const pending = await receipt('client', { status: 'PENDING_APPROVAL' });
      const approved = await post(
        `/admin/receipts/${pending.id}/approve`,
        'ta',
        {
          notes: 'Moisture checked twice',
        },
      );
      expect(approved.status).toBeLessThan(300);
      const log = await prisma.activityLog.findFirst({
        where: { entityId: pending.id, action: 'receipt.approved' },
      });
      expect([log.userId, log.metadata.notes]).toEqual([
        id.ta,
        'Moisture checked twice',
      ]);

      const lot = await receipt('client');
      const pledge = await pledges.createPledge(id.client, {
        receiptId: lot.id,
        financierId: id.org,
        quantity: '1',
      });
      await pledges.acceptPledge(id.fin, pledge.id, { otp: OTP });
      const accepted = await prisma.activityLog.findFirst({
        where: { entityId: pledge.id, action: 'pledge.accepted' },
      });
      expect([accepted.tenantId, accepted.userId]).toEqual([
        id.tenantA,
        id.fin,
      ]);
    });
  });
  describe('FE reply to phase 2', () => {
    it('A: says which approvals the admin may not make', async () => {
      const deposit = (actorUserId: string) =>
        ledger.deposit({
          tenantId: id.tenantA,
          clientId: id.client,
          commodityId: id.maize,
          warehouseId: id.w1,
          quantity: '2',
          dateOfDeposit: new Date(),
          actorUserId,
          idempotencyKey: `fe-reply-a:${randomUUID()}`,
        });
      const own = await deposit(id.ta);
      const other = await deposit(id.wm);
      const flag = async (rid: string) =>
        data(await get(`/admin/receipts/${rid}`, 'ta')).selfApprovalBlocked;
      expect([await flag(own.id), await flag(other.id)]).toEqual([true, false]);
      const pending = new Map<string, boolean>(
        data(
          await get('/admin/receipts/pending-approvals?limit=100', 'ta'),
        ).data.map((r: any) => [r.id, r.selfApprovalBlocked]),
      );
      expect([pending.get(own.id), pending.get(other.id)]).toEqual([
        true,
        false,
      ]);
      const listed = data(
        await get('/admin/receipts?approvalStatus=PENDING&limit=100', 'ta'),
      ).data.find((r: any) => r.id === own.id);
      expect(listed.selfApprovalBlocked).toBe(true);

      // A withdrawal whose payment this admin confirmed.
      const w = await withdrawalOf();
      await post(`/withdrawals/${w.id}/confirm-payment`, 'ta');
      const held = (await prisma.withdrawal.findUnique({ where: { id: w.id } }))
        .receiptId;
      const row = data(await get(`/admin/receipts/${held}`, 'ta'));
      expect([row.request.kind, row.selfApprovalBlocked]).toEqual([
        'WITHDRAWAL',
        true,
      ]);
      // Its withdrawals still carry numbers (DATA-01).
      expect(typeof row.withdrawals[0].quantity).toBe('number');
      const tried = await post(`/withdrawals/${w.id}/approve`, 'ta');
      expect([tried.status, tried.body.code]).toEqual([
        403,
        'SELF_APPROVAL_NOT_ALLOWED',
      ]);
    });

    it('C: the later of two same-day prices applies; a scheduled one can be cancelled', async () => {
      const at = new Date(Date.now() - DAY);
      for (const [pricePerUnit, createdAt] of [
        [100, new Date(Date.now() - 60_000)],
        [200, new Date()],
      ] as const) {
        await prisma.commodityPrice.create({
          data: {
            tenantId: id.tenantA,
            commodityId: id.soy,
            unit: 'METRIC_TON',
            pricePerUnit,
            setById: id.ta,
            effectiveAt: at,
            createdAt,
          },
        });
      }
      const detail = data(
        await get(`/admin/reference-prices?commodityId=${id.soy}`, 'ta'),
      );
      expect(detail.current.pricePerUnit).toBe('200.00');

      const scheduled = data(
        await put('/admin/reference-prices', 'ta', {
          commodityId: id.soy,
          pricePerUnit: 300,
          unit: 'METRIC_TON',
          effectiveFrom: ymd(utcDay(5)),
        }),
      );
      const soy = async () =>
        data(await get('/admin/reference-prices', 'ta')).items.find(
          (i: any) => i.commodityId === id.soy,
        );
      expect((await soy()).next.pricePerUnit).toBe('300.00');
      expect(
        (await del(`/admin/reference-prices/${scheduled.id}`, 'ta')).status,
      ).toBe(200);
      expect((await soy()).next).toBeNull();
      const log = await prisma.activityLog.findFirst({
        where: { entityId: id.soy, action: 'reference_price.cancelled' },
      });
      expect(log.userId).toBe(id.ta);
      const inEffect = await del(
        `/admin/reference-prices/${detail.current.id}`,
        'ta',
      );
      expect([inEffect.status, inEffect.body.code]).toEqual([
        409,
        'PRICE_ALREADY_EFFECTIVE',
      ]);
    });

    it('D: a deposit that fails grading names what failed', async () => {
      // Grading comes after the fee check, so tenant B needs a policy.
      const priced = await prisma.storageFeePolicy.count({
        where: { tenantId: id.tenantB, isActive: true },
      });
      if (!priced) {
        await prisma.storageFeePolicy.create({
          data: {
            tenantId: id.tenantB,
            feeType: 'PER_MT_PER_DAY',
            rate: 50,
            billingFrequency: 'DAILY',
            gracePeriodDays: 0,
            latePenaltyPct: 0,
          },
        });
      }
      const res = await post('/manager/deposits', 'wmB', {
        clientId: id.clientB,
        commodityId: id.maizeB,
        warehouseId: id.wB,
        quantity: 1,
        measurements: { [id.moisture]: 20 },
      });
      expect([res.status, res.body.code, res.body.failingParameters]).toEqual([
        400,
        'DEPOSIT_FAILS_GRADING',
        ['Moisture'],
      ]);
    });

    it('E: trade and receipt conflicts have codes; listings give expiry and unit', async () => {
      const lot = await receipt('client');
      const listing = await post('/trades', 'client', {
        receiptId: lot.id,
        pricePerUnit: 10,
      });
      expect(listing.status).toBe(201);
      const tradeId = data(listing).id;
      expect(data(listing)).toMatchObject({
        unit: 'METRIC_TON',
        expiresAt: expect.any(String),
      });
      expect(data(await get(`/trades/${tradeId}`, 'client'))).toMatchObject({
        unit: 'METRIC_TON',
        expiresAt: data(listing).expiresAt,
      });
      expect((await post(`/trades/${tradeId}/cancel`, 'client')).status).toBe(
        200,
      );
      const again = await post(`/trades/${tradeId}/cancel`, 'client');
      const settle = await post(`/trades/${tradeId}/settle`, 'ta', {
        buyerId: id.buyer,
      });
      expect([
        again.status,
        again.body.code,
        settle.status,
        settle.body.code,
      ]).toEqual([409, 'TRADE_NOT_LISTED', 409, 'TRADE_NOT_LISTED']);

      const pending = await receipt('client', { status: 'PENDING_APPROVAL' });
      const list = await post('/trades', 'client', {
        receiptId: pending.id,
        pricePerUnit: 10,
      });
      const withdraw = await post('/withdrawals', 'client', {
        receiptId: pending.id,
        quantity: 1,
        plannedDate: ymd(utcDay(1)),
      });
      expect([
        list.status,
        list.body.code,
        withdraw.status,
        withdraw.body.code,
      ]).toEqual([409, 'RECEIPT_NOT_ACTIVE', 409, 'RECEIPT_NOT_ACTIVE']);
      expect(list.body.message).not.toContain(pending.id);
    });

    it("E: the global admin sees each manager's contact email", async () => {
      const staff = data(
        await get(`/admin/tenants/${id.tenantA}/managers`, 'ga'),
      );
      expect(staff.find((u: any) => u.id === id.wm).contactEmail).toBe(
        emailOf('wm'),
      );
    });

    it('a release approval that exceeds the lien names the lien', async () => {
      const lot = await receipt('client');
      const pledge = await pledges.createPledge(id.client, {
        receiptId: lot.id,
        financierId: id.org,
        quantity: '4',
      });
      await pledges.acceptPledge(id.fin, pledge.id, { otp: OTP });
      const lien = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: pledge.id },
      });
      const req = await post('/me/release-requests', 'client', {
        financierId: id.org,
        requestedDate: ymd(utcDay(1)),
        lines: [{ lienId: lien.id, quantity: '3' }],
      });
      expect(req.status).toBe(201);
      // The lien shrinks after the request (as a partial release would).
      await prisma.lien.update({
        where: { id: lien.id },
        data: { remainingQuantity: '2' },
      });
      try {
        const res = await post(
          `/financier/release-requests/${data(req).id}/approve`,
          'fin',
          { otp: OTP },
        );
        expect(res.body).toMatchObject({
          code: 'QUANTITY_EXCEEDS_LIEN',
          lienId: lien.id,
          available: '2',
        });
      } finally {
        await prisma.lien.update({
          where: { id: lien.id },
          data: { remainingQuantity: '4' },
        });
      }
    });
  });
});
