/**
 * Test data for the FE team's end-to-end run of phase 2
 * (docs/fe-reply-phase-2.md, ask F). NOT for production: every account it
 * creates signs in with one password you choose.
 *
 * It creates one organisation, "FE Review Warehousing", with:
 *   - a tenant admin, a user who is both tenant admin and warehouse
 *     manager, a manager with a PIN and one without, and two clients;
 *   - two warehouses: Kano, with its own payment account and a desk
 *     sign-in, and Lagos, which uses the organisation's account;
 *   - Maize (a current reference price), Soybean (a scheduled price only)
 *     and Sorghum (no price);
 *   - storage-fee policies at Kano only, so nothing at Lagos can be priced;
 *   - receipts for both clients, and two deposits awaiting approval, one
 *     recorded by the admin-manager, who therefore can't approve it;
 *   - three banks: active (onboarded at Kano, asking for Lagos), suspended
 *     and offboarded.
 *
 * Usage, against a throwaway or test database only:
 *   DATABASE_URL=… FE_REVIEW_TARGET=<host>/<database> \
 *   FE_REVIEW_PASSWORD='<at least 10 characters>' \
 *     npm run seed:fe-review
 *
 * FE_REVIEW_TARGET must name the database DATABASE_URL points at, so a
 * stray .env can't aim this at the wrong one. Optional:
 *   FE_REVIEW_INBOX  an address whose plus-addresses receive every seeded
 *                    user's codes and emails (default: none; the seeded
 *                    addresses at FE_REVIEW_EMAIL_DOMAIN receive nothing)
 *   FE_REVIEW_EMAIL_DOMAIN  sign-in email domain (default fe-review.test)
 *   FE_REVIEW_PIN    the PIN-holding manager's PIN (default 2468)
 *
 * It runs once per database, and stops if the organisation exists.
 */
import * as bcrypt from 'bcrypt';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../src/prisma/prisma.service';
import { InventoryLedgerService } from '../src/inventory/inventory-ledger.service';

const SLUG = 'fe-review';
const DAY = 86_400_000;

function fail(message: string): never {
  console.error(`seed:fe-review: ${message}`);
  process.exit(1);
}

function target(url: string | undefined) {
  try {
    const u = new URL(url ?? '');
    return `${u.host}${u.pathname}`;
  } catch {
    return '';
  }
}

async function main() {
  if (process.env.NODE_ENV === 'production') {
    fail('refusing to run with NODE_ENV=production.');
  }
  const password = process.env.FE_REVIEW_PASSWORD ?? '';
  if (password.length < 10) {
    fail('set FE_REVIEW_PASSWORD (at least 10 characters).');
  }
  const pin = process.env.FE_REVIEW_PIN ?? '2468';
  if (!/^\d{4}$/.test(pin)) fail('FE_REVIEW_PIN must be 4 digits.');
  const domain = process.env.FE_REVIEW_EMAIL_DOMAIN ?? 'fe-review.test';
  const inbox = process.env.FE_REVIEW_INBOX;
  const db = target(process.env.DATABASE_URL);
  if (!db || process.env.FE_REVIEW_TARGET !== db) {
    fail(
      `set FE_REVIEW_TARGET to the database you mean to seed. DATABASE_URL points at "${db || '(unset)'}".`,
    );
  }

  const prisma = new PrismaService();
  const ledger = new InventoryLedgerService(prisma);
  try {
    if (await prisma.tenant.findUnique({ where: { slug: SLUG } })) {
      fail(`"${SLUG}" already exists in ${db}; seed a fresh database instead.`);
    }
    const hash = await bcrypt.hash(password, 10);
    const pinHash = await bcrypt.hash(pin, 10);
    const contact = (key: string) => {
      if (!inbox) return `${key}@${domain}`;
      const [local, host] = inbox.split('@');
      return `${local}+${key}@${host}`;
    };

    const roleId: Record<string, string> = {};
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

    const tenant = await prisma.tenant.create({
      data: {
        name: 'FE Review Warehousing',
        slug: SLUG,
        type: 'EXTERNAL',
        status: 'ACTIVE',
        paymentBankName: 'Zenith Bank',
        paymentAccountNumber: '0123456789',
        paymentAccountName: 'FE Review Warehousing Ltd',
        paymentInstructions: 'Use your withdrawal reference as the narration.',
      },
    });
    // Bank users sit in the first organisation, as the app puts them.
    const platform = await prisma.tenant.findFirstOrThrow({
      orderBy: { createdAt: 'asc' },
      select: { id: true },
    });

    const id: Record<string, string> = {};
    const accounts: Array<[string, string, string]> = [];
    const user = async (
      key: string,
      name: [string, string],
      roles: string[],
      extra: Record<string, unknown> = {},
    ) => {
      const u = await prisma.user.create({
        data: {
          email: `${key}@${domain}`,
          contactEmail: contact(key),
          password: hash,
          firstName: name[0],
          lastName: name[1],
          tenantId: tenant.id,
          status: 'ACTIVE',
          roles: { create: roles.map((r) => ({ roleId: roleId[r] })) },
          ...extra,
        },
      });
      id[key] = u.id;
      accounts.push([key, u.email, roles.join(' + ')]);
    };

    await user('admin', ['Amaka', 'Obi'], ['TENANT_ADMIN']);
    await user(
      'admin-manager',
      ['Tunde', 'Bello'],
      ['TENANT_ADMIN', 'WAREHOUSE_MANAGER'],
    );
    await user('manager-pin', ['Musa', 'Ibrahim'], ['WAREHOUSE_MANAGER'], {
      transactionPinHash: pinHash,
      transactionPinUpdatedAt: new Date(),
    });
    await user('manager-nopin', ['Ngozi', 'Eze'], ['WAREHOUSE_MANAGER']);
    await user('client-ada', ['Ada', 'Okafor'], ['CLIENT']);
    await user('client-bayo', ['Bayo', 'Adeyemi'], ['CLIENT']);

    const warehouse = async (key: string, data: Record<string, unknown>) => {
      const w = await prisma.warehouse.create({
        data: { tenantId: tenant.id, status: 'ACTIVE', ...data } as any,
      });
      id[key] = w.id;
    };
    await warehouse('kano', {
      name: 'Kano Central',
      code: 'FER-KAN',
      location: 'Kano',
      capacityMt: 5000,
      email: `desk-kano@${domain}`,
      passwordHash: hash,
      passwordSetAt: new Date(),
      mustChangePassword: false,
      paymentBankName: 'GTBank',
      paymentAccountNumber: '9876543210',
      paymentAccountName: 'FE Review Kano Central',
    });
    await warehouse('lagos', {
      name: 'Lagos Port',
      code: 'FER-LAG',
      location: 'Lagos',
      capacityMt: 3000,
    });

    for (const [manager, warehouses] of [
      ['admin-manager', ['kano']],
      ['manager-pin', ['kano']],
      ['manager-nopin', ['kano', 'lagos']],
    ] as const) {
      for (const w of warehouses) {
        await prisma.warehouseManagerAssignment.create({
          data: {
            tenantId: tenant.id,
            warehouseId: id[w],
            managerId: id[manager],
            assignedBy: id.admin,
          },
        });
      }
    }

    for (const [key, name, code] of [
      ['maize', 'Maize', 'FER-MZE'],
      ['soy', 'Soybean', 'FER-SOY'],
      ['sorghum', 'Sorghum', 'FER-SRG'],
    ]) {
      const c = await prisma.commodity.create({
        data: {
          tenantId: tenant.id,
          name,
          code,
          unitOfMeasure: 'METRIC_TON',
          numberOfGrades: 3,
        },
      });
      id[key] = c.id;
      await prisma.gradingParameter.create({
        data: {
          tenantId: tenant.id,
          commodityId: c.id,
          name: 'Moisture',
          unit: '%',
          thresholds: { 'Grade 1': 12, 'Grade 2': 14, 'Grade 3': 16 },
        },
      });
    }
    for (const [w, commodities] of [
      ['kano', ['maize', 'soy', 'sorghum']],
      ['lagos', ['maize', 'sorghum']],
    ] as const) {
      for (const c of commodities) {
        await prisma.warehouseCommodity.create({
          data: {
            tenantId: tenant.id,
            warehouseId: id[w],
            commodityId: id[c],
            storageFeePerUnit: 0,
          },
        });
      }
    }
    // Kano only: Lagos has no fee policy, so nothing there can be priced.
    await prisma.storageFeePolicy.create({
      data: {
        tenantId: tenant.id,
        warehouseId: id.kano,
        feeType: 'PER_MT_PER_DAY',
        rate: 150,
        billingFrequency: 'DAILY',
        gracePeriodDays: 3,
        latePenaltyPct: 10,
      },
    });
    await prisma.commodityPrice.createMany({
      data: [
        {
          tenantId: tenant.id,
          commodityId: id.maize,
          unit: 'METRIC_TON',
          pricePerUnit: 450000,
          setById: id.admin,
          effectiveAt: new Date(),
        },
        {
          tenantId: tenant.id,
          commodityId: id.soy,
          unit: 'METRIC_TON',
          pricePerUnit: 520000,
          setById: id.admin,
          effectiveAt: new Date(Date.now() + 7 * DAY),
        },
      ],
    });

    let code = 0;
    for (const [client, warehouses] of [
      ['client-ada', ['kano']],
      ['client-bayo', ['kano', 'lagos']],
    ] as const) {
      await prisma.clientProfile.create({
        data: {
          userId: id[client],
          tenantId: tenant.id,
          clientCode: `FER-${String(++code).padStart(4, '0')}`,
          registeredByManagerId: id['manager-pin'],
        },
      });
      for (const w of warehouses) {
        await prisma.clientWarehouseAttachment.create({
          data: {
            tenantId: tenant.id,
            clientId: id[client],
            warehouseId: id[w],
            attachedById: id['manager-pin'],
          },
        });
      }
    }

    // Receipts, through the ledger so every tree is sound.
    const deposit = async (
      client: string,
      commodity: string,
      w: string,
      quantity: string,
      by: string,
      approve: boolean,
    ) => {
      const r = await ledger.deposit({
        tenantId: tenant.id,
        clientId: id[client],
        commodityId: id[commodity],
        warehouseId: id[w],
        quantity,
        grade: 'Grade 1',
        dateOfDeposit: new Date(Date.now() - 20 * DAY),
        actorUserId: id[by],
        idempotencyKey: `fe-review:deposit:${randomUUID()}`,
      });
      if (approve) {
        await ledger.approveReceipt({
          tenantId: tenant.id,
          receiptId: r.id,
          actorUserId: id.admin,
          idempotencyKey: `fe-review:approve:${r.id}`,
        });
      }
      return r;
    };
    await deposit('client-ada', 'maize', 'kano', '20', 'manager-pin', true);
    await deposit('client-ada', 'soy', 'kano', '10', 'manager-pin', true);
    await deposit('client-bayo', 'maize', 'kano', '8', 'manager-pin', true);
    await deposit(
      'client-bayo',
      'sorghum',
      'lagos',
      '5',
      'manager-nopin',
      true,
    );
    // Awaiting approval: the admin can approve both; the admin-manager can't
    // approve the one they recorded (selfApprovalBlocked).
    await deposit('client-ada', 'maize', 'kano', '3', 'manager-pin', false);
    await deposit('client-bayo', 'maize', 'kano', '2', 'admin-manager', false);

    // Banks.
    const bank = async (
      key: string,
      name: string,
      status: 'ACTIVE' | 'SUSPENDED' | 'OFFBOARDED',
      person: [string, string],
      links: Array<[string, 'PENDING' | 'ACTIVE' | 'OFFBOARDED']>,
    ) => {
      const org = await prisma.financierOrg.create({
        data: { name, status, licenseNumber: `FER-${key.toUpperCase()}` },
      });
      const u = await prisma.user.create({
        data: {
          email: `${key}@${domain}`,
          contactEmail: contact(key),
          password: hash,
          firstName: person[0],
          lastName: person[1],
          tenantId: platform.id,
          financierOrgId: org.id,
          status: status === 'OFFBOARDED' ? 'DEACTIVATED' : 'ACTIVE',
          roles: { create: { roleId: roleId.FINANCIER } },
        },
      });
      accounts.push([key, u.email, `FINANCIER (${status.toLowerCase()} bank)`]);
      for (const [w, linkStatus] of links) {
        await prisma.warehouseLink.create({
          data: {
            tenantId: tenant.id,
            financierOrgId: org.id,
            warehouseId: id[w],
            status: linkStatus,
            createdById: u.id,
            ...(linkStatus === 'PENDING'
              ? {}
              : {
                  decidedById: id.admin,
                  decidedAt: new Date(),
                  signedAt: linkStatus === 'ACTIVE' ? new Date() : null,
                  decisionReason:
                    linkStatus === 'OFFBOARDED'
                      ? `${name} was offboarded.`
                      : null,
                }),
          },
        });
      }
    };
    await bank(
      'bank-harvest',
      'FER Harvest Bank',
      'ACTIVE',
      ['Kemi', 'Ade'],
      [
        ['kano', 'ACTIVE'],
        ['lagos', 'PENDING'],
      ],
    );
    await bank(
      'bank-suspended',
      'FER Suspended Bank',
      'SUSPENDED',
      ['Sani', 'Umar'],
      [['kano', 'ACTIVE']],
    );
    await bank(
      'bank-offboarded',
      'FER Offboarded Bank',
      'OFFBOARDED',
      ['Ife', 'Ola'],
      [['kano', 'OFFBOARDED']],
    );

    console.log(`Seeded "${tenant.name}" in ${db}.`);
    console.log('Every account below signs in with FE_REVIEW_PASSWORD.');
    for (const [key, email, roles] of accounts) {
      console.log(`  ${key.padEnd(16)} ${email.padEnd(34)} ${roles}`);
    }
    console.log(
      `  Warehouse desk   desk-kano@${domain}: pick a manager; ${'manager-pin'} uses PIN ${pin}, manager-nopin has none.`,
    );
    console.log(
      inbox
        ? `  Codes and emails go to ${inbox} (plus-addressed per user).`
        : `  Codes and emails go to @${domain}, which receives nothing: set FE_REVIEW_INBOX for an inbox.`,
    );
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
