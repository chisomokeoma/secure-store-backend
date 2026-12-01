/**
 * Shared set-up for the phase 3 e2e suites: boots the real application
 * (same pipeline as main.ts) against a disposable Postgres and Redis, records
 * outgoing email instead of sending it, and seeds a small world of two
 * tenants. Like the earlier phase suites, it only runs when
 * E2E_DATABASE_URL points at localhost, and refuses to seed anything else:
 *
 *   DATABASE_URL=postgresql://postgres@localhost:55533/ss_e2e \
 *     npx prisma migrate deploy
 *   E2E_DATABASE_URL=postgresql://postgres@localhost:55533/ss_e2e \
 *   E2E_REDIS_URL=redis://localhost:56480 \
 *     npx jest --config ./test/jest-e2e.json test/phase3
 */
import { INestApplication } from '@nestjs/common';
import request from 'supertest';
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DB_URL = process.env.E2E_DATABASE_URL;
export const runsLocally =
  !!DB_URL && /@(localhost|127\.0\.0\.1)[:/]/.test(DB_URL);
export const suite = runsLocally ? describe : describe.skip;

export const PASSWORD = 'Str0ngPassw0rd';
export const PIN = '4321';
export const DESK_PASSWORD = 'Desk-Passw0rd';
const DAY = 86_400_000;

export interface SentEmail {
  method: string;
  to: string;
  args: Record<string, unknown>;
}

export interface Harness {
  app: INestApplication;
  prisma: any;
  id: Record<string, string>;
  token: Record<string, string>;
  suffix: string;
  /** Every email the app asked to send, newest last. */
  emails: SentEmail[];
  /** While true, sending email fails as if the queue were down (503). */
  failEmails: (on: boolean) => void;
  api: () => ReturnType<typeof request>;
  get: (path: string, who?: string) => request.Test;
  post: (path: string, who?: string, body?: object) => request.Test;
  patch: (path: string, who: string, body?: object) => request.Test;
  del: (path: string, who: string) => request.Test;
  data: (res: request.Response) => any;
  emailOf: (key: string) => string;
  signIn: (email: string, password?: string) => request.Test;
  login: (key: string) => Promise<string>;
  user: (
    key: string,
    roles: string[],
    tenantId: string,
    extra?: Record<string, unknown>,
  ) => Promise<any>;
  client: (key: string, tenantId: string) => Promise<void>;
  receipt: (owner: string, opts?: Record<string, unknown>) => Promise<any>;
  upload: (who: string, kind: string, subjectUserId?: string) => Promise<any>;
  env: Record<string, string>;
  close: () => Promise<void>;
}

/**
 * Boots the app. `env` adds or overrides environment variables before the
 * app module loads; `seed` runs after the common seed.
 */
export async function bootHarness(
  opts: { env?: Record<string, string>; label?: string } = {},
): Promise<Harness> {
  const label = opts.label ?? 'P3';
  const uploadDir = mkdtempSync(join(tmpdir(), 'ss-e2e-'));
  const env: Record<string, string> = {
    DATABASE_URL: DB_URL!,
    REDIS_URL: process.env.E2E_REDIS_URL ?? 'redis://localhost:56480',
    JWT_SECRET: `e2e-${'h'.repeat(60)}`,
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
    TERMS_VERSION: '2026-11-01',
    E2E_LABEL: label,
    ...opts.env,
  };
  Object.assign(process.env, env);

  /* eslint-disable @typescript-eslint/no-require-imports */
  const { Test } =
    require('@nestjs/testing') as typeof import('@nestjs/testing');
  const { AppModule } =
    require('../../src/app.module') as typeof import('../../src/app.module');
  const { configureApp } =
    require('../../src/app.setup') as typeof import('../../src/app.setup');
  const { EmailService } =
    require('../../src/email/email.service') as typeof import('../../src/email/email.service');
  const { PrismaService } =
    require('../../src/prisma/prisma.service') as typeof import('../../src/prisma/prisma.service');
  /* eslint-enable @typescript-eslint/no-require-imports */

  // Record every send* call on the real EmailService's surface.
  const emails: SentEmail[] = [];
  let emailsFail = false;
  const { ServiceUnavailableException } =
    require('@nestjs/common') as typeof import('@nestjs/common');
  const recorder: Record<string, unknown> = {
    enqueueTest: async () => ({ jobId: 'stub' }),
  };
  for (const method of Object.getOwnPropertyNames(EmailService.prototype)) {
    if (!method.startsWith('send')) continue;
    recorder[method] = async (args: Record<string, unknown>) => {
      if (emailsFail) {
        throw new ServiceUnavailableException({
          code: 'EMAIL_UNAVAILABLE',
          message: 'e2e: email is down',
          retryAfterSeconds: 60,
        });
      }
      emails.push({ method, to: String(args?.to ?? ''), args });
    };
  }

  const moduleRef = await Test.createTestingModule({ imports: [AppModule] })
    .overrideProvider(EmailService)
    .useValue(recorder)
    .compile();
  const app = moduleRef.createNestApplication();
  configureApp(app);
  // On 127.0.0.1, not `::`: on macOS a server on `::` can share a port
  // with another process's 127.0.0.1 listener, which then gets the
  // requests and answers 404.
  await app.listen(0, '127.0.0.1');
  const prisma: any = app.get(PrismaService);
  const [{ db }] =
    await prisma.$queryRaw`SELECT current_database()::text AS db`;
  if (
    process.env.DATABASE_URL !== DB_URL ||
    db !== new URL(DB_URL!).pathname.slice(1)
  ) {
    await app.close();
    throw new Error(`Refusing to seed: connected to "${db}"`);
  }

  const id: Record<string, string> = {};
  const roleId: Record<string, string> = {};
  const token: Record<string, string> = {};
  const suffix = randomUUID().slice(0, 8);
  let seq = 0;

  const api = () => request(app.getHttpServer());
  const as = (req: request.Test, who?: string) =>
    who ? req.set('Authorization', `Bearer ${token[who]}`) : req;
  const emailOf = (key: string) => `${key.toLowerCase()}-${suffix}@e2e.test`;
  const data = (res: request.Response) => res.body.responseData;
  const signIn = (email: string, password = PASSWORD) =>
    api().post('/store/v1/auth/login').send({ email, password });

  const h: Harness = {
    app,
    prisma,
    id,
    token,
    suffix,
    emails,
    failEmails: (on) => {
      emailsFail = on;
    },
    api,
    env,
    get: (path, who) => as(api().get(`/store/v1${path}`), who),
    post: (path, who, body = {}) =>
      as(api().post(`/store/v1${path}`), who).send(body),
    patch: (path, who, body = {}) =>
      as(api().patch(`/store/v1${path}`), who).send(body),
    del: (path, who) => as(api().delete(`/store/v1${path}`), who),
    data,
    emailOf,
    signIn,
    async login(key) {
      const res = await signIn(emailOf(key));
      if (res.status >= 300) {
        throw new Error(`sign-in for ${key}: ${res.status} ${res.text}`);
      }
      token[key] = data(res).access_token;
      return token[key];
    },
    async user(key, roles, tenantId, extra = {}) {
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
    },
    async client(key, tenantId) {
      await h.user(key, ['CLIENT'], tenantId);
      await prisma.clientProfile.create({
        data: {
          userId: id[key],
          tenantId,
          clientCode: `CLT-${label}-${suffix}-${++seq}`,
        },
      });
    },
    async receipt(owner, o: Record<string, any> = {}) {
      const rid = randomUUID();
      const pending = o.status === 'PENDING_APPROVAL';
      return prisma.receipt.create({
        data: {
          id: rid,
          receiptNumber: `WR-${label}-${suffix}-${++seq}`,
          status: o.status ?? 'ACTIVE',
          approvalStatus: pending ? 'PENDING' : 'APPROVED',
          tenantId: o.tenantId ?? id.tenantA,
          commodityId: o.commodityId ?? id.maize,
          warehouseId: o.warehouseId ?? id.w1,
          clientId: id[owner],
          quantity: o.quantity ?? '10',
          rootReceiptId: rid,
          sourceTxnType: 'DEPOSIT',
          dateOfDeposit: o.depositedAt ?? new Date(Date.now() - 5 * DAY),
        },
      });
    },
    async upload(who, kind, subjectUserId) {
      const q = subjectUserId ? `&subjectUserId=${subjectUserId}` : '';
      const res = await as(
        api().post(`/store/v1/storage/upload?kind=${kind}${q}`),
        who,
      ).attach('file', Buffer.from('%PDF-1.4\n%e2e\n'), {
        filename: 'doc.pdf',
        contentType: 'application/pdf',
      });
      if (res.status !== 201) {
        throw new Error(`upload: ${res.status} ${res.text}`);
      }
      return data(res);
    },
    async close() {
      await app.close();
      rmSync(uploadDir, { recursive: true, force: true });
    },
  };

  try {
    await seedCommon(h, prisma, roleId, id);
  } catch (err) {
    await h.close();
    throw err;
  }
  return h;
}

/** Two tenants, their staff and clients, warehouses, maize and a fee policy. */
async function seedCommon(
  h: Harness,
  prisma: any,
  roleId: Record<string, string>,
  id: Record<string, string>,
) {
  const { suffix } = h;
  const label = h.env.E2E_LABEL;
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
  ] as const) {
    const t = await prisma.tenant.create({
      data: {
        name: `${label} ${key} ${suffix}`,
        slug: `${label.toLowerCase()}-${key.toLowerCase()}-${suffix}`,
        ...extra,
      },
    });
    id[key] = t.id;
  }
  await h.user('ga', ['GLOBAL_ADMIN'], id.tenantA);
  await h.user('ta', ['TENANT_ADMIN'], id.tenantA);
  await h.user('wm', ['WAREHOUSE_MANAGER'], id.tenantA, {
    transactionPinHash: await bcrypt.hash(PIN, 4),
  });
  await h.client('client', id.tenantA);
  await h.client('other', id.tenantA);
  await h.user('taB', ['TENANT_ADMIN'], id.tenantB);
  await h.client('clientB', id.tenantB);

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
  ] as const) {
    const w = await prisma.warehouse.create({
      data: {
        name: `${label} ${key} ${suffix}`,
        location: 'Kano',
        tenantId,
        ...extra,
      },
    });
    id[key] = w.id;
  }
  await prisma.warehouseManagerAssignment.create({
    data: {
      tenantId: id.tenantA,
      warehouseId: id.w1,
      managerId: id.wm,
      assignedBy: id.ta,
    },
  });
  for (const [key, tenantId] of [
    ['maize', id.tenantA],
    ['maizeB', id.tenantB],
  ]) {
    const c = await prisma.commodity.create({
      data: {
        name: `${label} ${key} ${suffix}`,
        unitOfMeasure: 'METRIC_TON',
        tenantId,
      },
    });
    id[key] = c.id;
  }
  await prisma.warehouseCommodity.create({
    data: {
      tenantId: id.tenantA,
      warehouseId: id.w1,
      commodityId: id.maize,
      storageFeePerUnit: 0,
    },
  });
  const moisture = await prisma.gradingParameter.create({
    data: {
      tenantId: id.tenantA,
      commodityId: id.maize,
      name: 'Moisture',
      unit: '%',
      thresholds: { 'Grade 1': 12, 'Grade 2': 14, 'Grade 3': 16 },
    },
  });
  id.moisture = moisture.id;
  await prisma.clientWarehouseAttachment.create({
    data: {
      tenantId: id.tenantA,
      clientId: id.client,
      warehouseId: id.w1,
      attachedById: id.wm,
    },
  });
  const policy = await prisma.storageFeePolicy.create({
    data: {
      tenantId: id.tenantA,
      feeType: 'PER_MT_PER_DAY',
      rate: 100,
      billingFrequency: 'DAILY',
      gracePeriodDays: 0,
      latePenaltyPct: 0,
    },
  });
  id.policy = policy.id;

  for (const key of ['ga', 'ta', 'wm', 'client', 'other', 'taB', 'clientB']) {
    await h.login(key);
  }
}
