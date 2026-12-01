/**
 * Phase 0 regression suite (docs/backend-go-live-plan.md, §5 "Contain").
 *
 * Boots the real application — same request pipeline as main.ts — against a
 * disposable Postgres and Redis, seeds two tenants, and checks each phase 0
 * fix end to end over HTTP. It never touches the database in .env: it only
 * runs when E2E_DATABASE_URL points at localhost, and is skipped otherwise.
 *
 *   docker run -d --rm --name ss-e2e-pg -e POSTGRES_PASSWORD=pw \
 *     -e POSTGRES_DB=ss_e2e -p 55433:5432 postgres:16-alpine
 *   docker run -d --rm --name ss-e2e-redis -p 56380:6379 redis:7-alpine
 *   DATABASE_URL=postgresql://postgres:pw@localhost:55433/ss_e2e \
 *     npx prisma migrate deploy
 *   E2E_DATABASE_URL=postgresql://postgres:pw@localhost:55433/ss_e2e \
 *   E2E_REDIS_URL=redis://localhost:56380 \
 *     npx jest --config ./test/jest-e2e.json test/phase0-security.e2e-spec.ts
 *
 * Outgoing email is replaced by an in-memory recorder, so nothing is sent.
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import * as jwt from 'jsonwebtoken';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Real Postgres and Redis behind Docker's port forwarding: allow for a slow
// first connection instead of jest's 5 s default.
jest.setTimeout(30_000);

const DB_URL = process.env.E2E_DATABASE_URL;
const runsLocally = !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
const suite = runsLocally ? describe : describe.skip;

const JWT_SECRET = `e2e-${'s'.repeat(60)}`;
const PASSWORD = 'Str0ngPassw0rd';
const DESK_PASSWORD = 'DeskPassw0rd';
const API_BASE = 'http://api.e2e.test/store/v1';
const FRONTEND = 'http://fe.e2e.test';
const SECRET_KEYS = new Set([
  'password',
  'passwordHash',
  'transactionPinHash',
  'codeHash',
  'tokenHash',
]);

/** Paths of any credential-looking keys anywhere in a JSON value. */
function secretKeyPaths(value: unknown, path = '$'): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((v, i) => secretKeyPaths(v, `${path}[${i}]`));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [
      ...(SECRET_KEYS.has(k) ? [`${path}.${k}`] : []),
      ...secretKeyPaths(v, `${path}.${k}`),
    ]);
  }
  return [];
}

suite('Phase 0 containment (e2e)', () => {
  let app: INestApplication;
  let prisma: any;
  const sentEmails: { kind: string; args: any }[] = [];
  const id: Record<string, string> = {};
  const email: Record<string, string> = {};
  const token: Record<string, string> = {};
  const suffix = randomUUID().slice(0, 8);
  let uploadDir: string | undefined;

  const api = () => request(app.getHttpServer());
  const get = (path: string, who: string) =>
    api().get(`/store/v1${path}`).set('Authorization', `Bearer ${token[who]}`);
  const post = (path: string, who: string, body: object = {}) =>
    api()
      .post(`/store/v1${path}`)
      .set('Authorization', `Bearer ${token[who]}`)
      .send(body);
  const patch = (path: string, who: string, body: object = {}) =>
    api()
      .patch(`/store/v1${path}`)
      .set('Authorization', `Bearer ${token[who]}`)
      .send(body);

  async function login(who: string) {
    const res = await api()
      .post('/store/v1/auth/login')
      .send({ email: email[who], password: PASSWORD });
    expect(res.status).toBeLessThan(300);
    token[who] = res.body.responseData.access_token;
  }

  async function seed() {
    const roleId: Record<string, string> = {};
    for (const name of [
      'GLOBAL_ADMIN',
      'TENANT_ADMIN',
      'WAREHOUSE_MANAGER',
      'FINANCIER',
      'CLIENT',
    ]) {
      const role = await prisma.role.upsert({
        where: { name },
        update: {},
        create: { name },
      });
      roleId[name] = role.id;
    }
    const hash = await bcrypt.hash(PASSWORD, 4);

    const tenantA = await prisma.tenant.create({
      data: {
        name: `E2E A ${suffix}`,
        slug: `e2e-a-${suffix}`,
        type: 'INTERNAL',
      },
    });
    const tenantB = await prisma.tenant.create({
      data: { name: `E2E B ${suffix}`, slug: `e2e-b-${suffix}` },
    });
    id.tenantA = tenantA.id;
    id.tenantB = tenantB.id;

    const org = await prisma.financierOrg.create({
      data: { name: `E2E Bank ${suffix}` },
    });
    id.org = org.id;

    const users: [string, string, string, Record<string, unknown>?][] = [
      ['ga', 'GLOBAL_ADMIN', tenantA.id],
      ['taA', 'TENANT_ADMIN', tenantA.id],
      ['wmA', 'WAREHOUSE_MANAGER', tenantA.id],
      ['wmA2', 'WAREHOUSE_MANAGER', tenantA.id],
      ['client', 'CLIENT', tenantA.id],
      ['taB', 'TENANT_ADMIN', tenantB.id],
      ['wmB', 'WAREHOUSE_MANAGER', tenantB.id],
      ['fin', 'FINANCIER', tenantA.id, { financierOrgId: org.id }],
    ];
    for (const [key, role, tenantId, extra] of users) {
      const u = await prisma.user.create({
        data: {
          email: `${key.toLowerCase()}-${suffix}@e2e.test`,
          contactEmail: `${key.toLowerCase()}-${suffix}@inbox.e2e.test`,
          password: hash,
          firstName: key,
          lastName: 'E2E',
          tenantId,
          status: 'ACTIVE',
          roles: { create: { roleId: roleId[role] } },
          ...(extra ?? {}),
        },
      });
      id[key] = u.id;
      email[key] = u.email;
    }

    const warehouse = await prisma.warehouse.create({
      data: {
        name: `E2E Warehouse ${suffix}`,
        location: 'Kano',
        tenantId: tenantA.id,
        email: `desk-${suffix}@e2e.test`,
        passwordHash: await bcrypt.hash(DESK_PASSWORD, 4),
        mustChangePassword: false,
      },
    });
    id.warehouse = warehouse.id;
    email.desk = warehouse.email;
    await prisma.warehouseManagerAssignment.create({
      data: {
        tenantId: tenantA.id,
        warehouseId: warehouse.id,
        managerId: id.wmA,
        assignedBy: id.taA,
      },
    });

    const commodity = await prisma.commodity.create({
      data: {
        name: `E2E Maize ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        tenantId: tenantA.id,
      },
    });
    id.commodity = commodity.id;
    const commodityB = await prisma.commodity.create({
      data: {
        name: `E2E Sorghum ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        tenantId: tenantB.id,
      },
    });
    id.commodityB = commodityB.id;
    await prisma.warehouseCommodity.create({
      data: {
        warehouseId: warehouse.id,
        commodityId: commodity.id,
        tenantId: tenantA.id,
        storageFeePerUnit: 0,
      },
    });

    const receipt = async (status: string, quantity: number) => {
      const rid = randomUUID();
      await prisma.receipt.create({
        data: {
          id: rid,
          receiptNumber: `WR-E2E-${rid.slice(0, 8)}`,
          status,
          approvalStatus: 'APPROVED',
          tenantId: tenantA.id,
          commodityId: commodity.id,
          warehouseId: warehouse.id,
          clientId: id.client,
          quantity,
          rootReceiptId: rid,
          dateOfDeposit: new Date(),
        },
      });
      return rid;
    };
    id.receipt = await receipt('ACTIVE', 100);
    id.lienReceipt = await receipt('HELD_LIEN', 20);

    const withdrawal = await prisma.withdrawal.create({
      data: {
        reference: `WD-E2E-${suffix}`,
        tenantId: tenantA.id,
        receiptId: id.receipt,
        clientId: id.client,
        quantity: 10,
        plannedDate: new Date(),
        status: 'PAID_PENDING_APPROVAL',
        storageFee: 1000,
        handlingFee: 10000,
        totalFee: 11000,
      },
    });
    id.withdrawal = withdrawal.id;

    const pledge = await prisma.pledge.create({
      data: {
        tenantId: tenantA.id,
        receiptId: id.lienReceipt,
        heldReceiptId: id.lienReceipt,
        clientId: id.client,
        financierOrgId: org.id,
        warehouseId: warehouse.id,
        quantity: 20,
        unit: 'METRIC_TON',
        status: 'ACCEPTED',
        expiresAt: new Date(Date.now() + 86_400_000),
      },
    });
    const lien = await prisma.lien.create({
      data: {
        tenantId: tenantA.id,
        pledgeId: pledge.id,
        receiptId: id.lienReceipt,
        clientId: id.client,
        financierOrgId: org.id,
        quantity: 20,
        remainingQuantity: 20,
      },
    });
    id.lien = lien.id;

    await prisma.clientProfile.create({
      data: {
        userId: id.client,
        tenantId: tenantA.id,
        clientCode: `CLT-E2E-${suffix}`,
      },
    });
  }

  beforeAll(async () => {
    uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
    Object.assign(process.env, {
      DATABASE_URL: DB_URL,
      REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56380',
      JWT_SECRET,
      FRONTEND_URL: FRONTEND,
      STORAGE_PUBLIC_BASE_URL: API_BASE,
      STORAGE_LOCAL_DIR: uploadDir,
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: '1',
      SMTP_USER: '',
      SMTP_PASS: '',
      NODE_ENV: 'test',
      // Rate limits have their own suite (phase3-throttling).
      THROTTLE_ENABLED: 'false',
    });
    // Loaded only now, so the modules read the environment set above
    // (Prisma's own .env loading never overrides a variable already set).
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
    /* eslint-enable @typescript-eslint/no-require-imports */

    const record = (kind: string) => async (args: any) => {
      sentEmails.push({ kind, args });
    };
    const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(EmailService)
      .useValue({
        sendTransactionOtpEmail: record('otp'),
        sendWelcomeEmail: record('welcome'),
        sendPasswordResetEmail: record('reset'),
        enqueueTest: async () => ({ jobId: 'stub' }),
      })
      .compile();
    app = moduleRef.createNestApplication();
    configureApp(app);
    // On 127.0.0.1, not `::`: on macOS a server on `::` can share a port
    // with another process's 127.0.0.1 listener, which then gets the
    // requests and answers 404.
    await app.listen(0, '127.0.0.1');
    prisma = app.get(PrismaService);

    // Last line of defence before writing anything: the live connection
    // must be the disposable database named in E2E_DATABASE_URL.
    const [{ db }] =
      await prisma.$queryRaw`SELECT current_database()::text AS db`;
    const expectedDb = new URL(DB_URL!).pathname.slice(1);
    if (process.env.DATABASE_URL !== DB_URL || db !== expectedDb) {
      throw new Error(
        `Refusing to seed: connected to "${db}", expected "${expectedDb}"`,
      );
    }

    await seed();
    for (const who of ['ga', 'taA', 'wmA', 'client', 'taB', 'fin']) {
      await login(who);
    }
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    if (uploadDir) rmSync(uploadDir, { recursive: true, force: true });
  });

  describe('SEC-01 / SEC-02: only access tokens authenticate', () => {
    it('login issues typed access tokens', () => {
      expect(jwt.decode(token.client)).toMatchObject({
        typ: 'access',
        sub: id.client,
      });
    });

    it('rejects a token without a typ, even when signed with the real secret', async () => {
      const legacy = jwt.sign(
        { sub: id.client, roles: ['CLIENT'], tenantId: id.tenantA },
        JWT_SECRET,
      );
      const res = await api()
        .get('/store/v1/users/me')
        .set('Authorization', `Bearer ${legacy}`);
      expect(res.status).toBe(401);
    });

    it('warehouse step tokens cannot call the API', async () => {
      const desk = await api()
        .post('/store/v1/auth/warehouse-login')
        .send({ email: email.desk, password: DESK_PASSWORD });
      expect(desk.status).toBeLessThan(300);
      const stepToken = desk.body.responseData.selectToken;
      expect(stepToken).toBeTruthy();

      for (const path of [
        '/receipts',
        '/withdrawals',
        '/me/pledges',
        '/me/release-requests',
        '/me/transactions',
        '/notifications',
        '/dashboard/commodity-breakdown',
      ]) {
        const res = await api()
          .get(`/store/v1${path}`)
          .set('Authorization', `Bearer ${stepToken}`);
        expect({ path, status: res.status }).toEqual({ path, status: 401 });
      }
    });

    it('a step token signed with the access secret is refused by select-manager', async () => {
      const forged = jwt.sign(
        {
          typ: 'wh-select-manager',
          warehouseId: id.warehouse,
          tenantId: id.tenantA,
        },
        JWT_SECRET,
      );
      const res = await api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({ selectToken: forged, managerId: id.wmA });
      expect(res.status).toBe(401);
    });
  });

  describe('AZ-02: desk sessions stay inside the warehouse tenant', () => {
    it("ignores a roster row that points at another tenant's manager", async () => {
      // Simulates a row written before assign-managers validated its ids.
      await prisma.warehouseManagerAssignment.create({
        data: {
          tenantId: id.tenantA,
          warehouseId: id.warehouse,
          managerId: id.wmB,
          assignedBy: id.taA,
        },
      });
      const desk = await api()
        .post('/store/v1/auth/warehouse-login')
        .send({ email: email.desk, password: DESK_PASSWORD });
      const rosterIds = desk.body.responseData.managers.map((m: any) => m.id);
      expect(rosterIds).toContain(id.wmA);
      expect(rosterIds).not.toContain(id.wmB);

      const select = await api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({
          selectToken: desk.body.responseData.selectToken,
          managerId: id.wmB,
        });
      expect(select.status).toBe(401);

      await prisma.warehouseManagerAssignment.deleteMany({
        where: { warehouseId: id.warehouse, managerId: id.wmB },
      });
    });

    it('issues a working session for a manager on the roster', async () => {
      // Since AZ-05 the manager proves who they are with their own PIN.
      await prisma.user.update({
        where: { id: id.wmA },
        data: { transactionPinHash: await bcrypt.hash('4321', 4) },
      });
      const desk = await api()
        .post('/store/v1/auth/warehouse-login')
        .send({ email: email.desk, password: DESK_PASSWORD });
      const select = await api()
        .post('/store/v1/auth/warehouse-login/select-manager')
        .send({
          selectToken: desk.body.responseData.selectToken,
          managerId: id.wmA,
          pin: '4321',
        });
      expect(select.status).toBeLessThan(300);
      const session = select.body.responseData.access_token;
      const res = await api()
        .get('/store/v1/manager/warehouses')
        .set('Authorization', `Bearer ${session}`);
      expect(res.status).toBe(200);
    });

    it('refuses to roster a manager from another tenant', async () => {
      const res = await post(
        `/admin/warehouses/${id.warehouse}/assign-managers`,
        'taA',
        {
          managerIds: [id.wmB],
        },
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_MANAGER_IDS');
    });
  });

  describe('EXP-01 / EXP-02: no credential fields in responses', () => {
    const cases: [string, string][] = [
      ['client', '/users/me'],
      ['client', '/me/dashboard'],
      ['client', '/me/transactions'],
      ['client', '/me/transactions/WITHDRAWAL/:withdrawal'],
      ['client', '/receipts'],
      ['client', '/receipts/:receipt'],
      ['client', '/withdrawals/:withdrawal'],
      ['wmA', '/admin/withdrawals/pending'],
      ['wmA', '/admin/receipts/:receipt'],
      ['wmA', '/manager/transactions/WITHDRAWAL/:withdrawal'],
      ['wmA', '/manager/withdrawals/:withdrawal'],
      ['wmA', '/manager/receipts/:receipt'],
      ['taA', '/admin/warehouses'],
      ['taA', '/admin/warehouses/:warehouse'],
      ['taA', '/admin/managers'],
      ['taA', '/admin/managers/:wmA/warehouses'],
      ['taA', '/admin/storage-fees'],
      ['taA', '/transactions/:withdrawal'],
      ['fin', '/financier/warehouses'],
    ];
    it.each(cases)('%s GET %s', async (who, template) => {
      const path = template.replace(/:(\w+)/g, (_m, k) => id[k]);
      const res = await get(path, who);
      expect(res.status).toBe(200);
      expect(secretKeyPaths(res.body)).toEqual([]);
    });

    it('never shows a client the desk login of their warehouse', async () => {
      const res = await get(
        `/me/transactions/WITHDRAWAL/${id.withdrawal}`,
        'client',
      );
      const warehouse = res.body.responseData.record.receipt.warehouse;
      expect(warehouse.name).toBeTruthy();
      expect(warehouse).not.toHaveProperty('email');
      expect(warehouse).not.toHaveProperty('mustChangePassword');
    });

    it('manager status changes return no hashes', async () => {
      const res = await post(`/admin/managers/${id.wmA2}/suspend`, 'taA');
      expect(res.status).toBeLessThan(300);
      expect(secretKeyPaths(res.body)).toEqual([]);
    });
  });

  describe('AZ-01 / FLOW-13: admin bodies are typed', () => {
    it('ignores fields outside the DTO, including nested writes', async () => {
      const res = await patch(`/admin/warehouses/${id.warehouse}`, 'taA', {
        name: `E2E Warehouse renamed ${suffix}`,
        tenantId: id.tenantB,
        passwordHash: 'attacker-chosen',
        receipts: { updateMany: { where: {}, data: { status: 'WITHDRAWN' } } },
      });
      expect(res.status).toBe(200);
      const wh = await prisma.warehouse.findUnique({
        where: { id: id.warehouse },
        select: { tenantId: true, name: true, passwordHash: true },
      });
      expect(wh.tenantId).toBe(id.tenantA);
      expect(wh.name).toBe(`E2E Warehouse renamed ${suffix}`);
      expect(await bcrypt.compare(DESK_PASSWORD, wh.passwordHash)).toBe(true);
      const receipt = await prisma.receipt.findUnique({
        where: { id: id.receipt },
      });
      expect(receipt.status).toBe('ACTIVE');
    });

    it('accepts the edit form payload (managerIds + commodityIds) instead of failing', async () => {
      const res = await patch(`/admin/warehouses/${id.warehouse}`, 'taA', {
        name: `E2E Warehouse ${suffix}`,
        managerIds: [id.wmA],
        commodityIds: [id.commodity],
      });
      expect(res.status).toBe(200);
    });

    it('saves even when a rostered manager has since been suspended', async () => {
      // The edit form sends the whole roster back on every save.
      await prisma.user.update({
        where: { id: id.wmA2 },
        data: { status: 'SUSPENDED' },
      });
      await prisma.warehouseManagerAssignment.create({
        data: {
          tenantId: id.tenantA,
          warehouseId: id.warehouse,
          managerId: id.wmA2,
          assignedBy: id.taA,
        },
      });
      const res = await patch(`/admin/warehouses/${id.warehouse}`, 'taA', {
        name: `E2E Warehouse ${suffix}`,
        managerIds: [id.wmA, id.wmA2],
      });
      expect(res.status).toBe(200);
      await prisma.warehouseManagerAssignment.deleteMany({
        where: { warehouseId: id.warehouse, managerId: id.wmA2 },
      });
    });

    it('refuses a commodity from another tenant', async () => {
      const res = await patch(`/admin/warehouses/${id.warehouse}`, 'taA', {
        commodityIds: [id.commodityB],
      });
      expect(res.status).toBe(400);
    });

    it('answers 400, not 500, for a warehouse without a location', async () => {
      const res = await post('/admin/warehouses', 'taA', {
        name: 'No location',
      });
      expect(res.status).toBe(400);
    });

    it('creates a fee policy with grace and penalty left blank', async () => {
      const res = await post('/admin/storage-fees', 'taA', {
        feeType: 'PER_MT_PER_DAY',
        rate: 100,
        billingFrequency: 'MONTHLY',
        currency: 'NGN',
      });
      expect(res.status).toBe(201);
      expect(res.body.responseData).toMatchObject({
        gracePeriodDays: 0,
        latePenaltyPct: 0,
      });
      id.policy = res.body.responseData.id;
    });

    it('treats a cleared grace period or penalty as none', async () => {
      await prisma.storageFeePolicy.update({
        where: { id: id.policy },
        data: { gracePeriodDays: 5, latePenaltyPct: 2 },
      });
      const res = await patch(`/admin/storage-fees/${id.policy}`, 'taA', {
        gracePeriodDays: null,
        latePenaltyPct: null,
      });
      expect(res.status).toBe(200);
      const policy = await prisma.storageFeePolicy.findUnique({
        where: { id: id.policy },
      });
      expect(policy).toMatchObject({ gracePeriodDays: 0, latePenaltyPct: 0 });
    });

    it("refuses a fee policy that targets another tenant's commodity", async () => {
      const res = await post('/admin/storage-fees', 'taA', {
        feeType: 'PER_MT_PER_DAY',
        rate: 100,
        billingFrequency: 'MONTHLY',
        commodityId: id.commodityB,
      });
      expect(res.status).toBe(404);
    });

    it('answers 400 for an unknown grading logic', async () => {
      const res = await post('/admin/grading/commodities', 'taA', {
        name: `Custom ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        gradingLogic: 'CUSTOM',
      });
      expect(res.status).toBe(400);
    });
  });

  describe('FLOW-07: a removed manager can be rostered again', () => {
    it('reactivates the assignment and rotates the desk password', async () => {
      const del = await api()
        .delete(`/store/v1/admin/managers/${id.wmA}/warehouses/${id.warehouse}`)
        .set('Authorization', `Bearer ${token.taA}`);
      expect(del.status).toBe(200);
      const after = await prisma.warehouse.findUnique({
        where: { id: id.warehouse },
        select: { mustChangePassword: true },
      });
      expect(after.mustChangePassword).toBe(true);

      const res = await post(
        `/admin/warehouses/${id.warehouse}/assign-managers`,
        'taA',
        {
          managerIds: [id.wmA],
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.responseData).toEqual({
        assigned: 1,
        alreadyAssigned: 0,
      });
    });
  });

  describe('AZ-03 / SEC-04: removed routes', () => {
    it('no longer creates clients with a default password', async () => {
      const res = await post('/admin/clients', 'taA', {
        firstName: 'Amina',
        lastName: 'Yusuf',
      });
      expect(res.status).toBe(404);
    });

    it('no longer exposes role assignment', async () => {
      const res = await post(`/roles/assign/${id.client}`, 'client', {
        role: 'GLOBAL_ADMIN',
      });
      expect(res.status).toBe(404);
    });
  });

  describe('EXP-03: stored document links must be our own uploads', () => {
    it('refuses an off-platform agreement link', async () => {
      const res = await post(
        `/financier/warehouses/${id.warehouse}/onboard`,
        'fin',
        {
          agreementDocUrl: 'https://attacker.example/agreement.pdf',
        },
      );
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('FILE_NOT_ACCEPTED');
    });

    it('accepts an agreement uploaded through the storage API', async () => {
      const upload = await api()
        .post('/store/v1/storage/upload?kind=AGREEMENT_DOC')
        .set('Authorization', `Bearer ${token.fin}`)
        .attach('file', Buffer.from('%PDF-1.4\n%e2e\n'), {
          filename: 'agreement.pdf',
          contentType: 'application/pdf',
        });
      expect(upload.status).toBe(201);
      const res = await post(
        `/financier/warehouses/${id.warehouse}/onboard`,
        'fin',
        {
          agreementDocUrl: upload.body.responseData.url,
        },
      );
      expect(res.status).toBe(201);
    });

    it('refuses a court order that is not an uploaded file', async () => {
      const res = await post(`/admin/liens/${id.lien}/force-release`, 'ga', {
        reason: 'Court order 123',
        courtOrderDocUrl: 'n/a',
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('FILE_NOT_ACCEPTED');
      const lien = await prisma.lien.findUnique({ where: { id: id.lien } });
      expect(lien.status).toBe('ACTIVE');
    });

    it('refuses a subjectUserId that is not a user of the organisation', async () => {
      const res = await api()
        .post(
          '/store/v1/storage/upload?kind=AGREEMENT_DOC&subjectUserId=../../other',
        )
        .set('Authorization', `Bearer ${token.fin}`)
        .attach('file', Buffer.from('%PDF-1.4\n'), {
          filename: 'x.pdf',
          contentType: 'application/pdf',
        });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_SUBJECT_USER');
    });

    const managerInfo = () => ({
      firstName: 'wmA2',
      lastName: 'E2E',
      contactEmail: `wma2-${suffix}@inbox.e2e.test`,
    });

    it('refuses an off-platform manager photo', async () => {
      const res = await patch(`/admin/managers/${id.wmA2}`, 'taA', {
        personalInfo: {
          ...managerInfo(),
          profilePhotoUrl: 'https://attacker.example/me.png',
        },
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('FILE_NOT_ACCEPTED');
    });

    it('keeps a legacy photo that an edit form sends back unchanged', async () => {
      const legacy = 'https://legacy-cdn.example/photo.png';
      await prisma.user.update({
        where: { id: id.wmA2 },
        data: { profilePhotoUrl: legacy },
      });
      const res = await patch(`/admin/managers/${id.wmA2}`, 'taA', {
        personalInfo: { ...managerInfo(), profilePhotoUrl: legacy },
      });
      expect(res.status).toBe(200);
    });

    it.each(['profilePhotoUrl', 'idDocumentUrl'])(
      'refuses an off-platform client %s',
      async (field) => {
        const res = await patch(`/manager/clients/${id.client}`, 'wmA', {
          [field]: 'https://attacker.example/x.png',
        });
        expect(res.status).toBe(400);
        expect(res.body.code).toBe('FILE_NOT_ACCEPTED');
      },
    );

    it('accepts a client photo uploaded through the storage API', async () => {
      const upload = await api()
        .post('/store/v1/storage/upload?kind=PROFILE_PHOTO')
        .set('Authorization', `Bearer ${token.wmA}`)
        .attach('file', Buffer.from('\x89PNG\r\n\x1a\n'), {
          filename: 'photo.png',
          contentType: 'image/png',
        });
      expect(upload.status).toBe(201);
      const url = upload.body.responseData.url;
      const res = await patch(`/manager/clients/${id.client}`, 'wmA', {
        profilePhotoUrl: url,
      });
      expect(res.status).toBe(200);
      const user = await prisma.user.findUnique({
        where: { id: id.client },
        select: { profilePhotoUrl: true },
      });
      expect(user.profilePhotoUrl).toBe(url);
    });

    it('lets a bank be edited with its legacy licence link sent back', async () => {
      const legacy = 'https://legacy-cdn.example/licence.pdf';
      await prisma.financierOrg.update({
        where: { id: id.org },
        data: { licenseDocUrl: legacy },
      });
      const same = await patch(`/admin/financiers/${id.org}`, 'ga', {
        licenseDocUrl: legacy,
        phoneNumber: '08000000000',
      });
      expect(same.status).toBe(200);
      const other = await patch(`/admin/financiers/${id.org}`, 'ga', {
        licenseDocUrl: 'https://attacker.example/licence.pdf',
      });
      expect(other.status).toBe(400);
      expect(other.body.code).toBe('FILE_NOT_ACCEPTED');
    });
  });

  describe('FLOW-02: wrong PIN or password is 403, never 401', () => {
    it('keeps the session on a wrong current PIN', async () => {
      const set = await post('/me/transaction-pin', 'client', {
        password: PASSWORD,
        pin: '1234',
      });
      expect(set.status).toBeLessThan(300);
      const res = await patch('/me/transaction-pin', 'client', {
        password: PASSWORD,
        currentPin: '9999',
        newPin: '4321',
      });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('PIN_INCORRECT');
    });

    it.each(['/users/me/change-password', '/me/change-password'])(
      'keeps the session on a wrong current password (%s)',
      async (path) => {
        const res = await post(path, 'client', {
          currentPassword: 'not-my-password',
          newPassword: 'N3wPassword',
          otp: '123456',
        });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('PASSWORD_INCORRECT');
      },
    );

    it('still reports the PIN as set after a profile update', async () => {
      const res = await patch('/users/me', 'client', { firstName: 'Renamed' });
      expect(res.status).toBe(200);
      expect(res.body.responseData.transactionPinSet).toBe(true);
    });
  });

  describe('client-only collateral routes', () => {
    it('refuse other roles', async () => {
      expect((await get('/me/pledges', 'taA')).status).toBe(403);
    });
    it('serve clients', async () => {
      expect((await get('/me/pledges', 'client')).status).toBe(200);
    });
  });

  describe('SEC-10 / ROB-02: errors', () => {
    it('answers an invalid enum with 400 and no database internals', async () => {
      const res = await get('/manager/withdrawals?status=NOT_A_STATUS', 'wmA');
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('INVALID_REQUEST');
      expect(JSON.stringify(res.body)).not.toMatch(/prisma|invocation/i);
      expect(res.body.requestId).toBe(res.headers['x-request-id']);
    });

    it('answers a duplicate with 409', async () => {
      // Same tenant on purpose: a clash with another tenant's commodity is
      // the FLOW-01 bug (platform-wide uniqueness), fixed in phase 1.
      const res = await post('/admin/grading/commodities', 'taA', {
        name: `E2E Maize ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
      });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('ALREADY_EXISTS');
    });
  });

  describe('FLOW-12: links point at real frontend routes', () => {
    it('password reset links use FRONTEND_URL/reset-password', async () => {
      const res = await api()
        .post('/store/v1/auth/forgot-password')
        .send({ email: email.taA });
      expect(res.status).toBeLessThan(300);
      const reset = sentEmails.find((e) => e.kind === 'reset');
      expect(reset?.args.resetUrl).toMatch(
        new RegExp(`^${FRONTEND}/reset-password\\?token=`),
      );
    });

    it('desk credentials point at FRONTEND_URL/warehouse-sign-in', async () => {
      const set = await api()
        .patch(`/store/v1/admin/warehouses/${id.warehouse}/credentials`)
        .set('Authorization', `Bearer ${token.taA}`)
        .send({ email: `desk2-${suffix}@e2e.test` });
      const reset = await post(
        `/admin/warehouses/${id.warehouse}/credentials/reset-password`,
        'taA',
      );
      for (const res of [set, reset]) {
        expect(res.status).toBeLessThan(300);
        expect(res.body.responseData.credentials.loginUrl).toBe(
          `${FRONTEND}/warehouse-sign-in`,
        );
      }
    });

    it('manager credentials point at FRONTEND_URL/sign-in', async () => {
      const res = await post(`/admin/managers/${id.wmA}/reset-password`, 'taA');
      expect(res.status).toBeLessThan(300);
      expect(res.body.responseData.credentials.loginUrl).toBe(
        `${FRONTEND}/sign-in`,
      );
    });
  });
});
