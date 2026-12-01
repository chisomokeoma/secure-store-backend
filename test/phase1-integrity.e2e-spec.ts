/**
 * Phase 1 regression suite (docs/backend-go-live-plan.md, §5 "Integrity").
 *
 * Boots the real application against a disposable Postgres and Redis and
 * drives the collateral, withdrawal and onboarding flows concurrently, then
 * checks the end state directly in the database and with the
 * reconciliation job. Like the phase 0 suite, it only runs when
 * E2E_DATABASE_URL points at localhost (see phase0-security.e2e-spec.ts for
 * the docker commands) and is skipped otherwise.
 *
 * OTP and PIN checks are stubbed here: they are not what this suite tests,
 * and 20 parallel acceptances can't share one "newest code only" OTP.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real Postgres behind Docker's port forwarding, plus deliberate races.
jest.setTimeout(120_000);

const DB_URL = process.env.E2E_DATABASE_URL;
const runsLocally = !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
const suite = runsLocally ? describe : describe.skip;

const PASSWORD = 'Str0ngPassw0rd';
const OTP = { otp: '123456' };

suite('Phase 1 integrity (e2e)', () => {
  let app: INestApplication;
  let uploadDir: string | undefined;
  let prisma: any;
  let pledges: any;
  let releases: any;
  let withdrawals: any;
  let links: any;
  let orgs: any;
  let recon: any;
  let financierSelf: any;
  const id: Record<string, string> = {};
  const roleId: Record<string, string> = {};
  const token: Record<string, string> = {};
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;

  const api = () => request(app.getHttpServer());
  const post = (path: string, who: string, body: object) =>
    api()
      .post(`/store/v1${path}`)
      .set('Authorization', `Bearer ${token[who]}`)
      .send(body);
  const get = (path: string, who: string) =>
    api().get(`/store/v1${path}`).set('Authorization', `Bearer ${token[who]}`);

  async function user(
    key: string,
    role: string,
    tenantId: string,
    extra: Record<string, unknown> = {},
  ) {
    const u = await prisma.user.create({
      data: {
        email: `${key.toLowerCase()}-${suffix}@e2e.test`,
        password: await bcrypt.hash(PASSWORD, 4),
        firstName: key,
        lastName: 'E2E',
        tenantId,
        status: 'ACTIVE',
        roles: { create: { roleId: roleId[role] } },
        ...extra,
      },
    });
    id[key] = u.id;
    return u;
  }

  async function login(key: string) {
    const res = await api()
      .post('/store/v1/auth/login')
      .send({
        email: `${key.toLowerCase()}-${suffix}@e2e.test`,
        password: PASSWORD,
      });
    expect(res.status).toBeLessThan(300);
    token[key] = res.body.responseData.access_token;
  }

  /** An approved, unsplit receipt owned by the client. */
  async function receipt(quantity: string, commodityId = id.maize) {
    const rid = randomUUID();
    await prisma.receipt.create({
      data: {
        id: rid,
        receiptNumber: `WR-P1-${suffix}-${++seq}`,
        status: 'ACTIVE',
        approvalStatus: 'APPROVED',
        tenantId: id.tenantA,
        commodityId,
        warehouseId: id.warehouse,
        clientId: id.client,
        quantity,
        rootReceiptId: rid,
        dateOfDeposit: new Date(Date.now() - 5 * 86_400_000),
      },
    });
    return rid;
  }

  /** A bank onboarded at the warehouse, with one active user. */
  async function newFinancier() {
    const n = ++seq;
    const org = await prisma.financierOrg.create({
      data: { name: `E2E Bank ${suffix}-${n}`, status: 'ACTIVE' },
    });
    const u = await user(`fin${n}`, 'FINANCIER', id.tenantA, {
      financierOrgId: org.id,
    });
    const link = await prisma.warehouseLink.create({
      data: {
        tenantId: id.tenantA,
        financierOrgId: org.id,
        warehouseId: id.warehouse,
        createdById: u.id,
        status: 'ACTIVE',
      },
    });
    return { orgId: org.id, userId: u.id, linkId: link.id };
  }

  async function pledgeOf(quantity: string, orgId = id.org) {
    return pledges.createPledge(id.client, {
      receiptId: await receipt(quantity),
      financierId: orgId,
      quantity,
    });
  }

  async function withdrawalOf(quantity = 4) {
    return withdrawals.createWithdrawalRequest(
      id.tenantA,
      {
        receiptId: await receipt('10'),
        quantity,
        plannedDate: new Date(Date.now() + 86_400_000).toISOString(),
      },
      id.client,
      id.client,
    );
  }

  const state = async (pledgeId: string) => {
    const pledge = await prisma.pledge.findUnique({ where: { id: pledgeId } });
    const leaf = await prisma.receipt.findUnique({
      where: { id: pledge.heldReceiptId },
    });
    const liens = await prisma.lien.findMany({ where: { pledgeId } });
    return { pledge, leaf, liens };
  };

  async function expectReconciled() {
    const trees = await recon.verifyAll(id.tenantA);
    const holders = await recon.verifyHolders(id.tenantA);
    expect([...trees.failures, ...holders.failures]).toEqual([]);
  }

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET: `e2e-${'p'.repeat(60)}`,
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
    const { ReleaseRequestsService } =
      require('../src/release-requests/release-requests.service') as typeof import('../src/release-requests/release-requests.service');
    const { WithdrawalsService } =
      require('../src/withdrawals/withdrawals.service') as typeof import('../src/withdrawals/withdrawals.service');
    const { WarehouseLinksService } =
      require('../src/warehouse-links/warehouse-links.service') as typeof import('../src/warehouse-links/warehouse-links.service');
    const { FinancierOrgsService } =
      require('../src/financier-orgs/financier-orgs.service') as typeof import('../src/financier-orgs/financier-orgs.service');
    const { InventoryReconService } =
      require('../src/inventory/inventory.recon') as typeof import('../src/inventory/inventory.recon');
    const { FinancierSelfService } =
      require('../src/financier/financier-self.service') as typeof import('../src/financier/financier-self.service');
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
    // Listen once, so parallel supertest requests share one bound server.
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
    pledges = app.get(PledgesService);
    releases = app.get(ReleaseRequestsService);
    withdrawals = app.get(WithdrawalsService);
    links = app.get(WarehouseLinksService);
    orgs = app.get(FinancierOrgsService);
    recon = app.get(InventoryReconService);
    financierSelf = app.get(FinancierSelfService);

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
        name: `P1 A ${suffix}`,
        slug: `p1-a-${suffix}`,
        type: 'INTERNAL',
      },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: `P1 B ${suffix}`, slug: `p1-b-${suffix}` },
    });
    id.tenantA = tenantA.id;
    id.tenantB = tenantB.id;
    await user('ga', 'GLOBAL_ADMIN', tenantA.id);
    await user('taA', 'TENANT_ADMIN', tenantA.id);
    await user('wmA', 'WAREHOUSE_MANAGER', tenantA.id);
    await user('client', 'CLIENT', tenantA.id);
    await user('taB', 'TENANT_ADMIN', tenantB.id);
    await user('wmB', 'WAREHOUSE_MANAGER', tenantB.id);

    const warehouse = await prisma.warehouse.create({
      data: {
        name: `P1 Warehouse ${suffix}`,
        location: 'Kano',
        tenantId: tenantA.id,
      },
    });
    id.warehouse = warehouse.id;
    const warehouseB = await prisma.warehouse.create({
      data: {
        name: `P1 Warehouse B ${suffix}`,
        location: 'Ibadan',
        tenantId: tenantB.id,
      },
    });
    for (const [managerId, warehouseId, tenantId, by] of [
      [id.wmA, warehouse.id, tenantA.id, id.taA],
      [id.wmB, warehouseB.id, tenantB.id, id.taB],
    ]) {
      await prisma.warehouseManagerAssignment.create({
        data: { tenantId, warehouseId, managerId, assignedBy: by },
      });
    }
    for (const [key, unitOfMeasure] of [
      ['maize', 'METRIC_TON'],
      ['rice', 'BAG'],
    ]) {
      const c = await prisma.commodity.create({
        data: {
          name: `P1 ${key} ${suffix}`,
          unitOfMeasure,
          tenantId: tenantA.id,
        },
      });
      id[key] = c.id;
      await prisma.warehouseCommodity.create({
        data: {
          warehouseId: warehouse.id,
          commodityId: c.id,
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
    const main = await newFinancier();
    id.org = main.orgId;
    id.fin = main.userId;

    for (const key of ['client', 'wmA', 'wmB', 'taA', 'taB', 'ga'])
      await login(key);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('INT-01: accept racing cancel', () => {
    it('20 accept/cancel pairs each end in exactly one consistent state', async () => {
      const created: Array<{ id: string }> = [];
      for (let i = 0; i < 20; i++) created.push(await pledgeOf('5'));

      const outcomes = await Promise.all(
        created.map((p) =>
          Promise.allSettled([
            pledges.acceptPledge(id.fin, p.id, OTP),
            pledges.cancelPledge(id.client, p.id),
          ]),
        ),
      );

      let accepted = 0;
      for (const [i, p] of created.entries()) {
        const { pledge, leaf, liens } = await state(p.id);
        const [accept, cancel] = outcomes[i];
        if (pledge.status === 'ACCEPTED') {
          accepted++;
          expect(accept.status).toBe('fulfilled');
          expect(cancel.status).toBe('rejected');
          expect(leaf.status).toBe('HELD_LIEN');
          expect(liens).toHaveLength(1);
          expect(liens[0].remainingQuantity.toString()).toBe(
            leaf.quantity.toString(),
          );
        } else {
          expect(pledge.status).toBe('CANCELLED');
          expect(cancel.status).toBe('fulfilled');
          expect(accept.status).toBe('rejected');
          expect(leaf.status).toBe('ACTIVE');
          expect(liens).toHaveLength(0);
        }
      }
      expect(accepted).toBeGreaterThanOrEqual(0);
      await expectReconciled();
    });

    it('a cancel after acceptance changes nothing', async () => {
      const p = await pledgeOf('2');
      await pledges.acceptPledge(id.fin, p.id, OTP);
      await expect(pledges.cancelPledge(id.client, p.id)).rejects.toMatchObject(
        {
          response: { code: 'PLEDGE_NOT_PENDING' },
        },
      );
      const { pledge, leaf, liens } = await state(p.id);
      expect([pledge.status, leaf.status, liens.length]).toEqual([
        'ACCEPTED',
        'HELD_LIEN',
        1,
      ]);
    });
  });

  describe('INT-02: release approval', () => {
    it('is all-or-nothing, and a retry leaves each lien equal to its held goods', async () => {
      const p1 = await pledgeOf('10');
      const p2 = await pledgeOf('8');
      await pledges.acceptPledge(id.fin, p1.id, OTP);
      await pledges.acceptPledge(id.fin, p2.id, OTP);
      const l1 = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: p1.id },
      });
      const l2 = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: p2.id },
      });
      const req = await releases.createReleaseRequest(id.client, {
        financierId: id.org,
        requestedDate: new Date().toISOString(),
        lines: [
          { lienId: l1.id, quantity: '4' },
          { lienId: l2.id, quantity: '3' },
        ],
      });

      // Liens are processed in id order: break the second one, so the
      // failure lands after the first lien has already been released.
      const [first, second] = [l1, l2].sort((a, b) => (a.id < b.id ? -1 : 1));
      await prisma.receipt.update({
        where: { id: second.receiptId },
        data: { status: 'ACTIVE' },
      });
      await expect(
        releases.approveReleaseRequest(id.fin, req.id, OTP),
      ).rejects.toMatchObject({ response: { code: 'LIEN_NOT_ACTIVE' } });

      const untouched = await prisma.lien.findUnique({
        where: { id: first.id },
      });
      const firstLeaf = await prisma.receipt.findUnique({
        where: { id: first.receiptId },
      });
      expect(untouched).toMatchObject({
        status: 'ACTIVE',
        receiptId: first.receiptId,
      });
      expect(untouched.remainingQuantity.toString()).toBe(
        first.remainingQuantity.toString(),
      );
      expect(firstLeaf.status).toBe('HELD_LIEN');
      expect(
        (await prisma.releaseRequest.findUnique({ where: { id: req.id } }))
          .status,
      ).toBe('PENDING');

      // Repair the second lien's goods and retry.
      await prisma.receipt.update({
        where: { id: second.receiptId },
        data: { status: 'HELD_LIEN' },
      });
      await releases.approveReleaseRequest(id.fin, req.id, OTP);
      for (const [lien, left] of [
        [l1, '6'],
        [l2, '5'],
      ] as const) {
        const now = await prisma.lien.findUnique({ where: { id: lien.id } });
        const leaf = await prisma.receipt.findUnique({
          where: { id: now.receiptId },
        });
        expect(now.status).toBe('PARTIALLY_RELEASED');
        expect(leaf.status).toBe('HELD_LIEN');
        expect(now.remainingQuantity.toString()).toBe(left);
        expect(leaf.quantity.toString()).toBe(left);
      }

      // Approving again is refused, not applied twice.
      await expect(
        releases.approveReleaseRequest(id.fin, req.id, OTP),
      ).rejects.toMatchObject({
        response: { code: 'RELEASE_REQUEST_NOT_PENDING' },
      });
      await expectReconciled();
    });

    it('refuses a request that names the same lien twice', async () => {
      const p = await pledgeOf('4');
      await pledges.acceptPledge(id.fin, p.id, OTP);
      const lien = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: p.id },
      });
      const res = await post('/me/release-requests', 'client', {
        financierId: id.org,
        requestedDate: new Date().toISOString(),
        lines: [
          { lienId: lien.id, quantity: '1' },
          { lienId: lien.id, quantity: '2' },
        ],
      });
      expect(res.status).toBe(400);
      await expect(
        releases.createReleaseRequest(id.client, {
          financierId: id.org,
          requestedDate: new Date().toISOString(),
          lines: [
            { lienId: lien.id, quantity: '1' },
            { lienId: lien.id, quantity: '2' },
          ],
        }),
      ).rejects.toMatchObject({ response: { code: 'DUPLICATE_LIEN_LINES' } });
    });
  });

  describe('financier dashboard', () => {
    it('rows name their commodity and organisation, since names repeat across organisations', async () => {
      const p = await pledgeOf('3');
      await pledges.acceptPledge(id.fin, p.id, OTP);
      const dashboard = await financierSelf.getDashboard(id.fin);
      expect(dashboard.byCommodity.length).toBeGreaterThan(0);
      for (const row of dashboard.byCommodity) {
        expect(row).toMatchObject({
          commodityId: expect.any(String),
          tenantId: id.tenantA,
          tenantName: `P1 A ${suffix}`,
        });
      }
      for (const row of dashboard.byWarehouse) {
        expect(row).toMatchObject({ tenantId: id.tenantA });
      }
    });
  });

  describe('INT-03: quantities are exact to 3 decimal places', () => {
    it('refuses 0.0005 at every entry point', async () => {
      const rid = await receipt('10');
      const cases: Array<[string, string, object]> = [
        [
          '/me/pledges',
          'client',
          { receiptId: rid, financierId: id.org, quantity: '0.0005' },
        ],
        [
          '/me/release-requests',
          'client',
          {
            financierId: id.org,
            requestedDate: new Date().toISOString(),
            lines: [{ lienId: randomUUID(), quantity: '0.0005' }],
          },
        ],
        [
          '/withdrawals/calculate',
          'client',
          { receiptId: rid, quantity: 0.0005 },
        ],
        [
          '/withdrawals',
          'client',
          {
            receiptId: rid,
            quantity: 0.0005,
            plannedDate: new Date().toISOString(),
          },
        ],
        [
          '/manager/deposits',
          'wmA',
          {
            clientId: id.client,
            commodityId: id.maize,
            warehouseId: id.warehouse,
            quantity: 0.0005,
            measurements: {},
          },
        ],
      ];
      for (const [path, who, body] of cases) {
        const res = await post(path, who, body);
        expect({ path, status: res.status }).toEqual({ path, status: 400 });
        expect(JSON.stringify(res.body)).toMatch(/quantity/i);
      }
    });

    it('requires whole bags', async () => {
      const rid = await receipt('10', id.rice);
      const pledge = await post('/me/pledges', 'client', {
        receiptId: rid,
        financierId: id.org,
        quantity: '1.5',
      });
      expect(pledge.status).toBe(400);
      expect(pledge.body.code).toBe('QUANTITY_PRECISION');
      const withdrawal = await post('/withdrawals', 'client', {
        receiptId: rid,
        quantity: 2.5,
        plannedDate: new Date(Date.now() + 86_400_000).toISOString(),
      });
      expect(withdrawal.status).toBe(400);
      expect(withdrawal.body.code).toBe('QUANTITY_PRECISION');
    });
  });

  describe('INT-04 / INT-06: withdrawals', () => {
    it('a reject racing a payment confirmation never leaves goods held', async () => {
      const ws: Array<{ id: string }> = [];
      for (let i = 0; i < 10; i++) ws.push(await withdrawalOf());
      await Promise.all(
        ws.map((w) =>
          Promise.allSettled([
            withdrawals.confirmPayment(id.tenantA, w.id, id.client, ['CLIENT']),
            withdrawals.rejectWithdrawal(id.tenantA, w.id, id.taA, 'race'),
          ]),
        ),
      );
      for (const w of ws) {
        const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
        const leaf = await prisma.receipt.findUnique({
          where: { id: row.receiptId },
        });
        expect(row.status).toBe('REJECTED');
        expect(leaf.status).not.toBe('HELD_WITHDRAWAL');
      }
      await expectReconciled();
    });

    it('an approval racing a reject leaves status and goods in agreement', async () => {
      const ws: Array<{ id: string }> = [];
      for (let i = 0; i < 10; i++) {
        const w = await withdrawalOf();
        await withdrawals.confirmPayment(id.tenantA, w.id, id.client, [
          'CLIENT',
        ]);
        ws.push(w);
      }
      await Promise.all(
        ws.map((w) =>
          Promise.allSettled([
            withdrawals.approveWithdrawal(id.tenantA, w.id, id.taA),
            withdrawals.rejectWithdrawal(id.tenantA, w.id, id.taA, 'race'),
          ]),
        ),
      );
      for (const w of ws) {
        const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
        const leaf = await prisma.receipt.findUnique({
          where: { id: row.receiptId },
        });
        if (row.status === 'APPROVED') {
          expect(leaf).toMatchObject({
            status: 'HELD_WITHDRAWAL',
            approvalStatus: 'APPROVED',
          });
        } else {
          expect(row.status).toBe('REJECTED');
          expect(leaf.status).toBe('ACTIVE');
        }
      }
      await expectReconciled();
    });

    it('dispatch charges the fee locked at payment, so a policy change blocks nothing (FEE-03)', async () => {
      const w = await withdrawalOf();
      await withdrawals.confirmPayment(id.tenantA, w.id, id.client, ['CLIENT']);
      await withdrawals.approveWithdrawal(id.tenantA, w.id, id.taA);
      const paid = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      await prisma.storageFeePolicy.updateMany({
        where: { tenantId: id.tenantA },
        data: { isActive: false },
      });
      try {
        await withdrawals.completeWithdrawal(id.tenantA, w.id, id.wmA);
      } finally {
        await prisma.storageFeePolicy.updateMany({
          where: { tenantId: id.tenantA },
          data: { isActive: true },
        });
      }
      const row = await prisma.withdrawal.findUnique({ where: { id: w.id } });
      const leaf = await prisma.receipt.findUnique({
        where: { id: row.receiptId },
      });
      // The goods leave and the withdrawal completes together (INT-06), at
      // the fee that was paid.
      expect([row.status, leaf.status]).toEqual(['COMPLETED', 'WITHDRAWN']);
      expect(row.totalFee.toString()).toBe(paid.totalFee.toString());
      expect(row.paidAmount.toString()).toBe(paid.totalFee.toString());
      expect(row.dispatchedById).toBe(id.wmA);
    });
  });

  describe('INT-07: offboarding', () => {
    it('offboarding a warehouse rejects its pending pledges and frees the goods', async () => {
      const f = await newFinancier();
      const p = await pledgeOf('3', f.orgId);
      await links.offboardWarehouse(f.userId, f.linkId);
      const { pledge, leaf } = await state(p.id);
      expect([pledge.status, leaf.status]).toEqual(['REJECTED', 'ACTIVE']);
      await expectReconciled();
    });

    it('a pledge cannot be accepted once the link is gone', async () => {
      const f = await newFinancier();
      const p = await pledgeOf('3', f.orgId);
      await prisma.warehouseLink.update({
        where: { id: f.linkId },
        data: { status: 'OFFBOARDED' },
      });
      await expect(
        pledges.acceptPledge(f.userId, p.id, OTP),
      ).rejects.toMatchObject({
        response: { code: 'FINANCIER_NOT_ONBOARDED' },
      });
      const { pledge, leaf, liens } = await state(p.id);
      expect([pledge.status, leaf.status, liens.length]).toEqual([
        'PENDING',
        'HELD_PLEDGE_PENDING',
        0,
      ]);
    });

    it('an acceptance racing an offboard never leaves a lien under a closed link', async () => {
      for (let i = 0; i < 5; i++) {
        const f = await newFinancier();
        const p = await pledgeOf('2', f.orgId);
        await Promise.allSettled([
          pledges.acceptPledge(f.userId, p.id, OTP),
          links.offboardWarehouse(f.userId, f.linkId),
        ]);
        const link = await prisma.warehouseLink.findUnique({
          where: { id: f.linkId },
        });
        const { pledge, leaf, liens } = await state(p.id);
        if (liens.length) {
          expect([link.status, pledge.status, leaf.status]).toEqual([
            'ACTIVE',
            'ACCEPTED',
            'HELD_LIEN',
          ]);
        } else {
          expect([link.status, pledge.status, leaf.status]).toEqual([
            'OFFBOARDED',
            'REJECTED',
            'ACTIVE',
          ]);
        }
      }
      await expectReconciled();
    });

    it('offboarding a bank rejects its pending pledges everywhere', async () => {
      const f = await newFinancier();
      const p = await pledgeOf('3', f.orgId);
      await orgs.offboardFinancierOrg(f.orgId, { reason: 'Licence withdrawn' });
      const { pledge, leaf } = await state(p.id);
      expect([pledge.status, leaf.status]).toEqual(['REJECTED', 'ACTIVE']);
    });

    it('counts partly released liens as live', async () => {
      const f = await newFinancier();
      const p = await pledgeOf('6', f.orgId);
      await pledges.acceptPledge(f.userId, p.id, OTP);
      const lien = await prisma.lien.findUniqueOrThrow({
        where: { pledgeId: p.id },
      });
      const req = await releases.createReleaseRequest(id.client, {
        financierId: f.orgId,
        requestedDate: new Date().toISOString(),
        lines: [{ lienId: lien.id, quantity: '1' }],
      });
      await releases.approveReleaseRequest(f.userId, req.id, OTP);
      const res = await get('/admin/financiers?limit=100', 'ga');
      const items = JSON.stringify(res.body);
      expect(res.status).toBe(200);
      const org = (res.body.responseData.items ?? res.body.responseData).find(
        (o: { id: string }) => o.id === f.orgId,
      );
      expect(org?.lienCount).toBe(1);
      expect(items).toContain(f.orgId);
    });
  });

  describe('FLOW-01: a second organisation can operate', () => {
    const codeOf = (res: request.Response) =>
      JSON.stringify(res.body).match(/CLT-\d{4}-\d{4,}/)?.[0];

    it('two organisations each register their first client', async () => {
      const a = await post('/manager/clients', 'wmA', {
        firstName: 'Ada',
        lastName: `One${suffix}`,
        email: `ada-${suffix}@inbox.e2e.test`,
      });
      const b = await post('/manager/clients', 'wmB', {
        firstName: 'Bola',
        lastName: `Two${suffix}`,
        email: `bola-${suffix}@inbox.e2e.test`,
      });
      expect([a.status, b.status]).toEqual([201, 201]);
      expect(codeOf(a)).toBe(`CLT-${new Date().getFullYear()}-0001`);
      expect(codeOf(b)).toBe(codeOf(a));
    });

    it('simultaneous registrations in one organisation get distinct codes', async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, (_, i) =>
          post('/manager/clients', 'wmA', {
            firstName: 'Par',
            lastName: `Allel${i}${suffix}`,
            email: `par${i}-${suffix}@inbox.e2e.test`,
          }),
        ),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      expect(new Set(results.map(codeOf)).size).toBe(5);
    });

    it('two organisations can each create "Maize" and reuse a warehouse code', async () => {
      const name = `Maize ${suffix}`;
      const commodities = await Promise.all([
        post('/admin/grading/commodities', 'taA', {
          name,
          unitOfMeasure: 'METRIC_TON',
        }),
        post('/admin/grading/commodities', 'taB', {
          name,
          unitOfMeasure: 'METRIC_TON',
        }),
      ]);
      expect(commodities.map((r) => r.status)).toEqual([201, 201]);
      const code = `WH-${suffix}`;
      const warehouses = await Promise.all([
        post('/admin/warehouses', 'taA', {
          name: 'North',
          location: 'Kano',
          code,
        }),
        post('/admin/warehouses', 'taB', {
          name: 'South',
          location: 'Lagos',
          code,
        }),
      ]);
      expect(warehouses.map((r) => r.status)).toEqual([201, 201]);
    });
  });
});
