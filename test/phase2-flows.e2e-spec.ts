/**
 * Phase 2 regression suite (docs/backend-go-live-plan.md, §5 "Flows and
 * scope"), batch 2A: SEC-03, SEC-05, SEC-07 and SEC-08.
 *
 * Boots the real application against a disposable Postgres and Redis, like
 * the phase 0 and phase 1 suites, and only runs when E2E_DATABASE_URL points
 * at localhost (see phase0-security.e2e-spec.ts for the docker commands).
 *
 * PIN and OTP checks are stubbed: they are not what this suite tests.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real Postgres behind Docker's port forwarding.
jest.setTimeout(60_000);

const DB_URL = process.env.E2E_DATABASE_URL;
const runsLocally = !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
const suite = runsLocally ? describe : describe.skip;

const PASSWORD = 'Str0ngPassw0rd';

suite('Phase 2 flows and scope (e2e)', () => {
  let app: INestApplication;
  let uploadDir: string | undefined;
  let prisma: any;
  let pledges: any;
  let withdrawals: any;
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
  const patch = (path: string, who: string, body: object) =>
    as(api().patch(`/store/v1${path}`), who).send(body);
  const get = (path: string, who: string) =>
    as(api().get(`/store/v1${path}`), who);
  /** GET a stored file by the URL the upload returned. */
  const readFile = (url: string, who: string) =>
    as(api().get(new URL(url).pathname), who);

  const emailOf = (key: string) => `${key.toLowerCase()}-${suffix}@e2e.test`;

  async function user(
    key: string,
    roles: string[],
    tenantId: string,
    extra: Record<string, unknown> = {},
  ) {
    const u = await prisma.user.create({
      data: {
        email: emailOf(key),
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

  const signIn = (key: string) =>
    api()
      .post('/store/v1/auth/login')
      .send({ email: emailOf(key), password: PASSWORD });

  async function login(key: string) {
    const res = await signIn(key);
    expect(res.status).toBeLessThan(300);
    token[key] = res.body.responseData.access_token;
  }

  /** An approved, unsplit receipt. */
  async function receipt(
    quantity: string,
    owner = id.client,
    extra: Record<string, unknown> = {},
  ) {
    const rid = randomUUID();
    await prisma.receipt.create({
      data: {
        id: rid,
        receiptNumber: `WR-P2-${suffix}-${++seq}`,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        tenantId: id.tenantA,
        commodityId: id.maize,
        warehouseId: id.warehouse,
        clientId: owner,
        quantity,
        rootReceiptId: rid,
        dateOfDeposit: new Date(Date.now() - 5 * 86_400_000),
        ...extra,
      },
    });
    return rid;
  }

  /** A bank onboarded at the warehouse, with one active, signed-in user. */
  async function newFinancier(key: string) {
    const org = await prisma.financierOrg.create({
      data: { name: `E2E Bank ${suffix}-${key}`, status: 'ACTIVE' },
    });
    const u = await user(key, ['FINANCIER'], id.tenantA, {
      financierOrgId: org.id,
    });
    await prisma.warehouseLink.create({
      data: {
        tenantId: id.tenantA,
        financierOrgId: org.id,
        warehouseId: id.warehouse,
        createdById: u.id,
        status: 'ACTIVE',
      },
    });
    await login(key);
    return org.id;
  }

  async function upload(who: string, kind: string, pdf = true) {
    const res = await as(
      api().post(`/store/v1/storage/upload?kind=${kind}`),
      who,
    ).attach(
      'file',
      Buffer.from(pdf ? '%PDF-1.4\n%e2e\n' : '\x89PNG\r\n\x1a\n'),
      pdf
        ? { filename: 'doc.pdf', contentType: 'application/pdf' }
        : { filename: 'photo.png', contentType: 'image/png' },
    );
    expect(res.status).toBe(201);
    return res.body.responseData.url as string;
  }

  /** A client withdrawal of 4 from a fresh receipt, awaiting payment. */
  const withdrawal = async () =>
    withdrawals.createWithdrawalRequest(
      id.tenantA,
      {
        receiptId: await receipt('10'),
        quantity: 4,
        plannedDate: new Date(Date.now() + 86_400_000).toISOString(),
      },
      id.client,
      id.client,
    );

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET: `e2e-${'q'.repeat(60)}`,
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
    const { WithdrawalsService } =
      require('../src/withdrawals/withdrawals.service') as typeof import('../src/withdrawals/withdrawals.service');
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
    // Every PIN and OTP check goes through these two; a null proof has
    // nothing to spend.
    jest.spyOn(security, 'verifyOtp').mockResolvedValue(null as never);
    jest.spyOn(security, 'verifyTransactionAuth').mockResolvedValue(null);
    jest
      .spyOn(security, 'requestTransactionOtp')
      .mockResolvedValue({ expiresInSeconds: 600 } as never);
    pledges = app.get(PledgesService);
    withdrawals = app.get(WithdrawalsService);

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
        name: `P2 A ${suffix}`,
        slug: `p2-a-${suffix}`,
        type: 'INTERNAL',
      },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: `P2 B ${suffix}`, slug: `p2-b-${suffix}` },
    });
    id.tenantA = tenantA.id;
    id.tenantB = tenantB.id;
    await user('ga', ['GLOBAL_ADMIN'], tenantA.id);
    await user('taA', ['TENANT_ADMIN'], tenantA.id);
    await user('taA2', ['TENANT_ADMIN'], tenantA.id);
    await user('wmA', ['WAREHOUSE_MANAGER'], tenantA.id);
    await user('client', ['CLIENT'], tenantA.id);
    await user('client2', ['CLIENT'], tenantA.id);
    await user('taB', ['TENANT_ADMIN'], tenantB.id);
    await user('wmB', ['WAREHOUSE_MANAGER'], tenantB.id);
    await prisma.clientProfile.create({
      data: {
        userId: id.client,
        tenantId: tenantA.id,
        clientCode: `CLT-P2-${suffix}`,
      },
    });

    for (const [key, name, tenantId] of [
      ['warehouse', `P2 Warehouse ${suffix}`, tenantA.id],
      ['warehouse2', `P2 Warehouse 2 ${suffix}`, tenantA.id],
      ['warehouseB', `P2 Warehouse B ${suffix}`, tenantB.id],
    ]) {
      const w = await prisma.warehouse.create({
        data: { name, location: 'Kano', tenantId },
      });
      id[key] = w.id;
    }
    await prisma.warehouseManagerAssignment.create({
      data: {
        tenantId: tenantA.id,
        warehouseId: id.warehouse,
        managerId: id.wmA,
        assignedBy: id.taA,
      },
    });
    const maize = await prisma.commodity.create({
      data: {
        name: `P2 maize ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        tenantId: tenantA.id,
      },
    });
    id.maize = maize.id;
    await prisma.warehouseCommodity.create({
      data: {
        warehouseId: id.warehouse,
        commodityId: maize.id,
        tenantId: tenantA.id,
        storageFeePerUnit: 0,
      },
    });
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

    for (const key of [
      'ga',
      'taA',
      'taA2',
      'wmA',
      'client',
      'client2',
      'taB',
      'wmB',
    ])
      await login(key);
    id.org1 = await newFinancier('fin1');
    id.org2 = await newFinancier('fin2');
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('SEC-03: clients act only on their own receipts', () => {
    const planned = () => new Date(Date.now() + 86_400_000).toISOString();

    it("refuses a withdrawal on another client's receipt as not found", async () => {
      const res = await post('/withdrawals', 'client2', {
        receiptId: await receipt('10'),
        quantity: 1,
        plannedDate: planned(),
      });
      expect(res.status).toBe(404);
    });

    it("doesn't quote a withdrawal on another client's receipt", async () => {
      const rid = await receipt('10');
      const other = await post('/withdrawals/calculate', 'client2', {
        receiptId: rid,
        quantity: 1,
      });
      expect(other.status).toBe(404);
      const own = await post('/withdrawals/calculate', 'client', {
        receiptId: rid,
        quantity: 1,
      });
      expect(own.status).toBe(200);
      const staff = await post('/withdrawals/calculate', 'taA', {
        receiptId: rid,
        quantity: 1,
      });
      expect(staff.status).toBe(200);
    });

    it("refuses a trade or a loan on another client's receipt as not found", async () => {
      const rid = await receipt('10');
      const trade = await post('/trades', 'client2', {
        receiptId: rid,
        pricePerUnit: 1000,
      });
      const loan = await post('/loans', 'client2', {
        receiptId: rid,
        amount: 1000,
        financierId: id.org1,
      });
      expect([trade.status, loan.status]).toEqual([404, 404]);
      const leaf = await prisma.receipt.findUnique({ where: { id: rid } });
      expect(leaf.status).toBe('ACTIVE');
    });

    it('keeps self-service creates for clients', async () => {
      const body = {
        receiptId: await receipt('10'),
        quantity: 1,
        plannedDate: planned(),
      };
      const staff = await post('/withdrawals', 'taA', body);
      expect(staff.status).toBe(403);
      const own = await post('/withdrawals', 'client', body);
      expect(own.status).toBe(201);
    });
  });

  describe('SEC-05: maker-checker on approvals', () => {
    it('keeps warehouse managers off the admin approval routes', async () => {
      const w = await withdrawal();
      const rid = await receipt('3', id.client, {
        status: 'PENDING_APPROVAL',
        approvalStatus: 'PENDING',
      });
      const results = await Promise.all([
        post(`/admin/withdrawals/${w.id}/approve`, 'wmA'),
        post(`/withdrawals/${w.id}/approve`, 'wmA'),
        post(`/withdrawals/${w.id}/complete`, 'wmA'),
        post(`/admin/receipts/${rid}/approve`, 'wmA'),
        patch(`/admin/receipts/${rid}/deposit-edit`, 'wmA', { quantity: 2 }),
      ]);
      expect(results.map((r) => r.status)).toEqual([403, 403, 403, 403, 403]);
    });

    it('the admin who confirmed a payment cannot approve the withdrawal', async () => {
      const w = await withdrawal();
      const confirm = await post(`/withdrawals/${w.id}/confirm-payment`, 'taA');
      expect(confirm.status).toBe(200);
      for (const path of [
        `/admin/withdrawals/${w.id}/approve`,
        `/withdrawals/${w.id}/approve`,
      ]) {
        const res = await post(path, 'taA');
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
      }
      const other = await post(`/admin/withdrawals/${w.id}/approve`, 'taA2');
      expect(other.status).toBeLessThan(300);
      const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      expect([row.status, row.approvedById]).toEqual(['APPROVED', id.taA2]);
    });

    it('a client-confirmed payment can be approved by any admin', async () => {
      const w = await withdrawal();
      expect(
        (await post(`/withdrawals/${w.id}/confirm-payment`, 'client')).status,
      ).toBe(200);
      const res = await post(`/withdrawals/${w.id}/approve`, 'taA');
      expect(res.status).toBe(200);
    });

    it('the admin who recorded a deposit cannot approve it', async () => {
      const rid = await receipt('3', id.client, {
        status: 'PENDING_APPROVAL',
        approvalStatus: 'PENDING',
      });
      await prisma.inventoryEvent.create({
        data: {
          tenantId: id.tenantA,
          rootReceiptId: rid,
          fromReceiptId: rid,
          eventType: 'DEPOSIT',
          txnType: 'DEPOSIT',
          quantity: '3',
          actorUserId: id.taA,
        },
      });
      const self = await post(`/admin/receipts/${rid}/approve`, 'taA');
      expect(self.status).toBe(403);
      expect(self.body.code).toBe('SELF_APPROVAL_NOT_ALLOWED');
      const other = await post(`/admin/receipts/${rid}/approve`, 'taA2');
      expect(other.status).toBeLessThan(300);
      const row = await prisma.receipt.findUnique({ where: { id: rid } });
      expect(row.status).toBe('ACTIVE');
    });
  });

  describe('SEC-07: files are readable only by people who can see their use', () => {
    let idDoc: string;

    beforeAll(async () => {
      idDoc = await upload('wmA', 'ID_DOCUMENT');
      const res = await patch(`/manager/clients/${id.client}`, 'wmA', {
        idDocumentUrl: idDoc,
      });
      expect(res.status).toBe(200);
    });

    it.each([
      ['the client', 'client', 200],
      ['a manager of the organisation', 'wmA', 200],
      ['a tenant admin of the organisation', 'taA', 200],
      ['a global admin', 'ga', 200],
      ['another client', 'client2', 404],
      ['staff of another organisation', 'wmB', 404],
      ['a tenant admin of another organisation', 'taB', 404],
      ['a bank user', 'fin1', 404],
    ])("a client's ID document: %s gets %s", async (_label, who, status) => {
      const res = await readFile(idDoc, who as string);
      expect(res.status).toBe(status);
    });

    it('an upload not yet attached stays within its organisation', async () => {
      const draft = await upload('wmA', 'CLIENT_DOCUMENT');
      expect((await readFile(draft, 'wmA')).status).toBe(200);
      expect((await readFile(draft, 'wmB')).status).toBe(404);
    });

    it("a bank's agreement: the bank and the warehouse's tenant admins only", async () => {
      const agreement = await upload('fin1', 'AGREEMENT_DOC');
      const onboard = await post(
        `/financier/warehouses/${id.warehouse2}/onboard`,
        'fin1',
        { agreementDocUrl: agreement },
      );
      expect(onboard.status).toBe(201);
      const statuses = await Promise.all(
        ['fin1', 'taA', 'fin2', 'wmA', 'taB', 'client'].map(
          async (who) => (await readFile(agreement, who)).status,
        ),
      );
      expect(statuses).toEqual([200, 200, 404, 404, 404, 404]);

      // All banks share one organisation, so another bank could otherwise
      // put this agreement on its own link and read it through that.
      const reuse = await post(
        `/financier/warehouses/${id.warehouse2}/onboard`,
        'fin2',
        { agreementDocUrl: agreement },
      );
      expect(reuse.status).toBe(400);
      expect(reuse.body.code).toBe('FILE_NOT_ACCEPTED');
    });

    it('refuses a malformed key as not found', async () => {
      const res = await get(
        `/files/client-documents/${id.tenantA}/x.pdf`,
        'taA',
      );
      expect(res.status).toBe(404);
    });
  });

  describe('SEC-08: an offboarded bank loses access', () => {
    let org: string;
    let pendingLink: string;
    let pledgeId: string;

    beforeAll(async () => {
      org = await newFinancier('fin3');
      const link = await prisma.warehouseLink.create({
        data: {
          tenantId: id.tenantA,
          financierOrgId: org,
          warehouseId: id.warehouse2,
          createdById: id.fin3,
          status: 'PENDING',
        },
      });
      pendingLink = link.id;
      const pledge = await pledges.createPledge(id.client, {
        receiptId: await receipt('5'),
        financierId: org,
        quantity: '5',
      });
      pledgeId = pledge.id;
      const res = await post(`/admin/financiers/${org}/offboard`, 'ga', {
        reason: 'Licence revoked',
      });
      expect(res.status).toBe(200);
    });

    it('closes its links, rejects its pledges and deactivates its users', async () => {
      const links = await prisma.warehouseLink.findMany({
        where: { financierOrgId: org },
      });
      expect(links.map((l: any) => l.status)).toEqual([
        'OFFBOARDED',
        'OFFBOARDED',
      ]);
      expect(links.every((l: any) => l.decidedById === id.ga)).toBe(true);
      const pledge = await prisma.pledge.findUnique({
        where: { id: pledgeId },
      });
      expect(pledge.status).toBe('REJECTED');
      const u = await prisma.user.findUnique({ where: { id: id.fin3 } });
      expect(u.status).toBe('DEACTIVATED');
    });

    it('refuses its existing tokens on every bank route', async () => {
      const results = await Promise.all([
        get('/financier/me', 'fin3'),
        get('/financier/dashboard', 'fin3'),
        get('/financier/liens', 'fin3'),
        get('/financier/warehouses', 'fin3'),
        get('/financier/pledges', 'fin3'),
        get('/financier/release-requests', 'fin3'),
        post('/financier/otp/request', 'fin3', {
          context: 'PLEDGE_ACCEPT',
          resourceId: pledgeId,
        }),
      ]);
      expect(results.map((r) => [r.status, r.body.code])).toEqual(
        results.map(() => [403, 'ORG_OFFBOARDED']),
      );
    });

    it('refuses sign-in, even for a user re-enabled by hand', async () => {
      const res = await signIn('fin3');
      expect([res.status, res.body.code]).toEqual([403, 'ORG_OFFBOARDED']);
      await prisma.user.update({
        where: { id: id.fin3 },
        data: { status: 'ACTIVE' },
      });
      const again = await signIn('fin3');
      expect([again.status, again.body.code]).toEqual([403, 'ORG_OFFBOARDED']);
    });

    it('a tenant admin can no longer approve its pending request', async () => {
      const res = await post(
        `/admin/warehouse-links/${pendingLink}/approve`,
        'taA',
      );
      expect(res.status).toBeGreaterThanOrEqual(400);
      const link = await prisma.warehouseLink.findUnique({
        where: { id: pendingLink },
      });
      expect(link.status).toBe('OFFBOARDED');
    });
  });

  describe('SEC-08 and FLOW-08: a suspended bank', () => {
    beforeAll(async () => {
      const res = await post(`/admin/financiers/${id.org2}/suspend`, 'ga');
      expect(res.status).toBeLessThan(300);
    });
    afterAll(async () => {
      await post(`/admin/financiers/${id.org2}/reactivate`, 'ga');
    });

    it('can sign in and read its profile, which shows the suspension', async () => {
      expect((await signIn('fin2')).status).toBeLessThan(300);
      const me = await get('/financier/me', 'fin2');
      expect(me.status).toBe(200);
      expect(JSON.stringify(me.body.responseData)).toContain('SUSPENDED');
    });

    it('still sees its business and can ask for a release code (D-3)', async () => {
      const results = await Promise.all([
        get('/financier/dashboard', 'fin2'),
        get('/financier/liens', 'fin2'),
        get('/financier/release-requests', 'fin2'),
        get('/financier/pledges', 'fin2'),
        post('/financier/otp/request', 'fin2', {
          context: 'RELEASE_APPROVE',
          resourceId: randomUUID(),
        }),
      ]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
    });

    it('is refused new business', async () => {
      const results = await Promise.all([
        post('/financier/otp/request', 'fin2', {
          context: 'PLEDGE_ACCEPT',
          resourceId: randomUUID(),
        }),
        patch('/financier/settings', 'fin2', { pledgeTtlDays: 5 }),
        post(`/financier/warehouses/${id.warehouse2}/onboard`, 'fin2', {
          agreementDocUrl: 'n/a',
        }),
      ]);
      expect(results.map((r) => [r.status, r.body.code])).toEqual(
        results.map(() => [403, 'FINANCIER_ORG_SUSPENDED']),
      );
    });
  });
});
