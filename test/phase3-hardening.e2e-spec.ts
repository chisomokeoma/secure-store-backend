/**
 * Phase 3 regression suite, batch 3A (docs/improvement-review.md): the
 * fixes for crashes, abuse and integrity found after phase 2. Runs only
 * against a local database (see test/support/e2e-harness.ts).
 */
import { bootHarness, Harness, suite } from './support/e2e-harness';
import { addDays, businessDate } from '../src/common/business-day';

jest.setTimeout(60_000);

suite('Phase 3A hardening (e2e)', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await bootHarness({ label: 'P3A' });
  });

  afterAll(async () => {
    await h?.close();
  });

  describe('R-01: stored files', () => {
    const keyOf = (url: string) => url.split('/files/')[1];

    it('serves a file with no-store and hardening headers', async () => {
      const up = await h.upload('client', 'CLIENT_DOCUMENT');
      const res = await h.get(`/files/${keyOf(up.url)}`, 'client');
      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toContain('application/pdf');
      expect(res.headers['cache-control']).toBe('private, no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['content-security-policy']).toContain('sandbox');
    });

    it('answers 404 for a folder, and keeps serving', async () => {
      const up = await h.upload('wm', 'CLIENT_DOCUMENT', h.id.client);
      const key = keyOf(up.url);
      const folder = key.split('/').slice(0, -1).join('/');
      for (const path of [folder, `${folder}/`]) {
        const res = await h.get(`/files/${path}`, 'wm');
        expect(res.status).toBe(404);
      }
      // The process is still up and serving.
      const again = await h.get(`/files/${key}`, 'wm');
      expect(again.status).toBe(200);
    });

    it('answers 404 for a key that was never an upload', async () => {
      const up = await h.upload('client', 'CLIENT_DOCUMENT');
      const parts = keyOf(up.url).split('/');
      parts[parts.length - 1] = 'secrets.txt';
      const res = await h.get(`/files/${parts.join('/')}`, 'client');
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(parts[1]);
    });
  });

  describe('R-04: deposit dates', () => {
    const deposit = (dateOfDeposit?: string) =>
      h.post('/manager/deposits', 'wm', {
        clientId: h.id.client,
        commodityId: h.id.maize,
        warehouseId: h.id.w1,
        quantity: 5,
        measurements: { [h.id.moisture]: 11 },
        ...(dateOfDeposit ? { dateOfDeposit } : {}),
      });
    const today = businessDate();

    it('refuses a date after today or more than 30 days back', async () => {
      for (const day of [addDays(today, 1), addDays(today, -31)]) {
        const res = await deposit(day);
        expect([res.status, res.body.code]).toEqual([
          400,
          'DEPOSIT_DATE_OUT_OF_RANGE',
        ]);
        expect(res.body).toMatchObject({
          earliest: addDays(today, -30),
          latest: today,
        });
      }
    });

    it('takes today, or a date in the window, and refuses it on an edit', async () => {
      const ok = await deposit(addDays(today, -30));
      expect(ok.status).toBe(201);
      const { receiptId } = h.data(ok);
      expect(await deposit()).toHaveProperty('status', 201);
      const edit = await h.patch(`/manager/deposits/${receiptId}`, 'wm', {
        dateOfDeposit: addDays(today, 2),
      });
      expect([edit.status, edit.body.code]).toEqual([
        400,
        'DEPOSIT_DATE_OUT_OF_RANGE',
      ]);
    });
  });

  describe('B-2: a withdrawal submitted twice', () => {
    it('creates one payment request, and refuses the other', async () => {
      const r = await h.receipt('client');
      const body = {
        receiptId: r.id,
        quantity: 2,
        plannedDate: addDays(businessDate(), 2),
      };
      const results = await Promise.all(
        [1, 2, 3].map(() => h.post('/withdrawals', 'client', body)),
      );
      const statuses = results.map((res) => res.status).sort();
      expect(statuses).toEqual([201, 409, 409]);
      for (const res of results.filter((x) => x.status === 409)) {
        expect(res.body.code).toBe('PENDING_WITHDRAWAL_EXISTS');
      }
      const rows = await h.prisma.withdrawal.count({
        where: { receiptId: r.id },
      });
      expect(rows).toBe(1);
    });
  });

  describe('B-17 and P2-13: numbering split children', () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { InventoryLedgerService } =
      require('../src/inventory/inventory-ledger.service') as typeof import('../src/inventory/inventory-ledger.service');
    const { randomUUID } =
      require('node:crypto') as typeof import('node:crypto');
    /* eslint-enable @typescript-eslint/no-require-imports */

    const holdPart = (receiptId: string) =>
      h.app.get(InventoryLedgerService).hold({
        tenantId: h.id.tenantA,
        sourceReceiptId: receiptId,
        quantity: '1',
        heldStatus: 'HELD_WITHDRAWAL',
        txnType: 'WITHDRAWAL',
        txnId: randomUUID(),
        idempotencyKey: `P3A:${randomUUID()}`,
      });

    it('numbers children from the root, even when its number is all letters', async () => {
      // Two roots whose random part is all letters: stripping letters from
      // a child's number once mapped both to the base "WR-<year>".
      const year = new Date().getFullYear();
      const letters = () =>
        Array.from({ length: 8 }, () =>
          String.fromCharCode(65 + Math.floor(Math.random() * 26)),
        ).join('');
      const roots: { id: string; receiptNumber: string }[] = [];
      for (let i = 0; i < 2; i++) {
        const r = await h.receipt('client');
        roots.push(
          await h.prisma.receipt.update({
            where: { id: r.id },
            data: { receiptNumber: `WR-${year}-${letters()}` },
          }),
        );
      }
      const numbers: string[] = [];
      for (const root of roots) {
        const first = await holdPart(root.id);
        const remainder = first.remainder!;
        const second = await holdPart(remainder.id);
        numbers.push(
          first.held.receiptNumber,
          remainder.receiptNumber,
          second.held.receiptNumber,
        );
        for (const n of numbers.slice(-3)) {
          expect(n.startsWith(`${root.receiptNumber}-`)).toBe(true);
        }
      }
      expect(new Set(numbers).size).toBe(numbers.length);
    });
  });

  describe('R-05: when email is down', () => {
    afterEach(() => h.failEmails(false));

    it('answers 503 for a code, and the earlier code still works', async () => {
      const ask = () =>
        h.post('/me/transactions/request-otp', 'client', {
          purpose: 'CHANGE_PASSWORD',
        });
      expect((await ask()).status).toBeLessThan(300);
      const live = () =>
        h.prisma.transactionOtp.findMany({
          where: {
            userId: h.id.client,
            purpose: 'CHANGE_PASSWORD',
            usedAt: null,
          },
        });
      const before = await live();
      expect(before).toHaveLength(1);

      h.failEmails(true);
      const res = await ask();
      expect([res.status, res.body.code]).toEqual([503, 'EMAIL_UNAVAILABLE']);
      expect(res.headers['retry-after']).toBe('60');
      const after = await live();
      expect(after.map((o: { id: string }) => o.id)).toEqual(
        before.map((o: { id: string }) => o.id),
      );
    });

    it('keeps forgot-password generic, and the earlier link valid', async () => {
      const email = h.emailOf('other');
      expect(
        (await h.post('/auth/forgot-password', undefined, { email })).status,
      ).toBe(201);
      h.failEmails(true);
      const res = await h.post('/auth/forgot-password', undefined, { email });
      expect(res.status).toBe(201);
      const live = await h.prisma.passwordResetToken.count({
        where: { userId: h.id.other, usedAt: null },
      });
      expect(live).toBe(1);
    });
  });

  describe("R-11: a client's transactions for the manager", () => {
    it('sends quantities as numbers', async () => {
      const r = await h.receipt('client', { quantity: '7.5' });
      await h.prisma.withdrawal.create({
        data: {
          reference: `W-P3A-${h.suffix}`,
          receiptId: r.id,
          clientId: h.id.client,
          tenantId: h.id.tenantA,
          quantity: '2.25',
          plannedDate: new Date(),
          status: 'PENDING_PAYMENT',
          storageFee: 0,
          handlingFee: 0,
          totalFee: 0,
          createdById: h.id.client,
        },
      });
      const res = await h.get(
        `/manager/clients/${h.id.client}/transactions`,
        'wm',
      );
      expect(res.status).toBe(200);
      const rows = h.data(res).data ?? h.data(res);
      const withdrawal = rows.find(
        (x: { type: string; reference: string }) =>
          x.type === 'WITHDRAWAL' && x.reference === `W-P3A-${h.suffix}`,
      );
      expect(withdrawal.quantity).toBe(2.25);
    });
  });

  describe('batch 3C: lists and validation', () => {
    it('pending approvals: what the admin can act on, a page at a time (B-19)', async () => {
      const deposit = await h.receipt('client', { status: 'PENDING_APPROVAL' });
      const lien = await h.receipt('client', { status: 'HELD_LIEN' });
      await h.prisma.receipt.update({
        where: { id: lien.id },
        data: { approvalStatus: 'PENDING' },
      });
      const res = await h.get(
        '/admin/receipts/pending-approvals?limit=100',
        'ta',
      );
      expect(res.status).toBe(200);
      const { data, meta } = h.data(res);
      const ids = data.map((r: { id: string }) => r.id);
      expect(ids).toContain(deposit.id);
      expect(ids).not.toContain(lien.id);
      expect(meta).toMatchObject({ page: 1, limit: 100 });
      expect(meta.total).toBeGreaterThanOrEqual(1);
    });

    it('caps a page at 100, and ignores a nonsense page (R-09)', async () => {
      const res = await h.get('/receipts?limit=10000000&page=abc', 'client');
      expect(res.status).toBe(200);
      expect(h.data(res).meta).toMatchObject({ page: 1, limit: 100 });

      // The admin's client list was a single unbounded array (INF-04).
      const clients = await h.get('/admin/clients?limit=1000', 'ta');
      expect(clients.status).toBe(200);
      const list = h.data(clients);
      expect(list.meta).toMatchObject({ page: 1, limit: 100 });
      expect(list.data.map((c: { id: string }) => c.id)).toContain(h.id.client);
      const one = h.data(await h.get('/admin/clients?limit=1', 'ta'));
      expect(one.data).toHaveLength(1);
      expect(one.meta.total).toBe(list.meta.total);
    });

    it('names the fields that failed validation (R-59), and wants 10-digit accounts (R-18)', async () => {
      const res = await h.post('/manager/clients', 'wm', {
        firstName: 'Bad',
        lastName: `Account${h.suffix}`,
        email: `bad-${h.suffix}@inbox.e2e.test`,
        bankAccountNumber: '12345',
      });
      expect([res.status, res.body.code]).toEqual([400, 'VALIDATION_FAILED']);
      expect(res.body.errors).toEqual([
        {
          field: 'bankAccountNumber',
          messages: ['bankAccountNumber must be 10 digits'],
        },
      ]);
      expect(res.body.message).toBe(
        'Validation failed: bankAccountNumber must be 10 digits',
      );
    });

    it('looks a client up by POST, with the identifier in the body (R-08)', async () => {
      const res = await h.post('/manager/clients/lookup', 'wm', {
        identifier: '12345678901',
      });
      expect(res.status).toBe(200);
      const old = await h.get(
        '/manager/clients/lookup?identifier=12345678901',
        'wm',
      );
      expect(old.headers.deprecation).toBe('true');
      expect(Object.keys(h.data(res)).sort()).toEqual(
        Object.keys(h.data(old)).sort(),
      );
    });
  });

  describe('R-17: search on the bank lists', () => {
    beforeAll(async () => {
      const org = await h.prisma.financierOrg.create({
        data: { name: `P3A Bank ${h.suffix}`, status: 'ACTIVE' },
      });
      h.id.org = org.id;
      await h.user('fin', ['FINANCIER'], h.id.tenantA, {
        financierOrgId: org.id,
      });
      await h.login('fin');
      await h.prisma.user.update({
        where: { id: h.id.client },
        data: { firstName: 'Adaeze', lastName: `Okafor${h.suffix}` },
      });
      // 25 pledges: more than the default page of 20.
      for (let i = 0; i < 25; i++) {
        const r = await h.receipt(i === 24 ? 'client' : 'other');
        await h.prisma.pledge.create({
          data: {
            tenantId: h.id.tenantA,
            receiptId: r.id,
            clientId: r.clientId,
            financierOrgId: org.id,
            warehouseId: h.id.w1,
            quantity: '1',
            unit: 'METRIC_TON',
            expiresAt: new Date(Date.now() + 86_400_000),
          },
        });
      }
    });

    it('pages past 20, and finds a pledge by every word of a name', async () => {
      const page2 = await h.get('/financier/pledges?page=2', 'fin');
      expect(h.data(page2)).toMatchObject({ total: 25, page: 2 });
      expect(h.data(page2).items).toHaveLength(5);
      const found = await h.get(
        `/financier/pledges?search=${encodeURIComponent(`adaeze okafor${h.suffix}`)}`,
        'fin',
      );
      expect(h.data(found).total).toBe(1);
      expect(h.data(found).items[0].client.id).toBe(h.id.client);
    });

    it("the FE's asks: a pledge by id, word search for clients, the client's code", async () => {
      const [mine] = h.data(await h.get('/me/pledges', 'client')).items;
      const own = await h.get(`/me/pledges/${mine.id}`, 'client');
      expect(own.status).toBe(200);
      expect(h.data(own).id).toBe(mine.id);
      expect((await h.get(`/me/pledges/${mine.id}`, 'other')).status).toBe(404);

      // "Adaeze Okafor…" spans two fields; it used to find nobody (R-24).
      const clients = await h.get(
        `/manager/clients?search=${encodeURIComponent(`Adaeze Okafor${h.suffix}`)}`,
        'wm',
      );
      expect(
        h.data(clients).data.map((c: { clientId: string }) => c.clientId),
      ).toEqual([h.id.client]);

      const me = h.data(await h.get('/users/me', 'client'));
      expect(me.clientCode).toEqual(expect.any(String));
      expect(h.data(await h.get('/users/me', 'wm')).clientCode).toBeNull();
    });

    it("the FE's 8 November asks: the desk password rule, and word search", async () => {
      // An admin's desk password follows the one password rule.
      for (const password of ['Ab1', 'weakpassword1']) {
        const res = await h.patch(
          `/admin/warehouses/${h.id.w2}/credentials`,
          'ta',
          {
            email: `desk-w2-${h.suffix}@e2e.test`,
            password,
          },
        );
        expect([res.status, res.body.code]).toEqual([400, 'PASSWORD_TOO_WEAK']);
      }

      // Warehouse links: every word matches the bank, warehouse or code.
      const link = await h.prisma.warehouseLink.create({
        data: {
          tenantId: h.id.tenantA,
          financierOrgId: h.id.org,
          warehouseId: h.id.w1,
          createdById: h.id.fin,
          status: 'ACTIVE',
        },
        include: { warehouse: true },
      });
      const linkIds = async (search: string) =>
        h
          .data(
            await h.get(
              `/admin/warehouse-links?search=${encodeURIComponent(search)}`,
              'ta',
            ),
          )
          .items.map((l: { id: string }) => l.id);
      const warehouseWord = link.warehouse.name.split(' ')[0];
      expect(await linkIds(`${h.suffix} ${warehouseWord}`)).toContain(link.id);
      expect(await linkIds(`${h.suffix} nowhere-${h.suffix}`)).toEqual([]);

      // Receipts: one word from the number, one from the warehouse.
      const [receipt] = h.data(
        await h.get('/receipts?pledgeable=true', 'client'),
      ).data;
      const receiptSearch = `${receipt.receiptNumber.slice(-4)} ${receipt.warehouseName.split(' ')[0]}`;
      const receipts = await h.get(
        `/receipts?pledgeable=true&search=${encodeURIComponent(receiptSearch)}`,
        'client',
      );
      expect(h.data(receipts).data.map((r: { id: string }) => r.id)).toContain(
        receipt.id,
      );

      // Admin transactions: one word from the client, one from the commodity.
      const all = h.data(
        await h.get('/admin/transactions?limit=100', 'ta'),
      ).data;
      const mine = all.find((t: { clientName: string }) =>
        t.clientName.includes('Adaeze'),
      );
      const txSearch = `Okafor${h.suffix} ${mine.commodity.split(' ')[0]}`;
      const found = h.data(
        await h.get(
          `/admin/transactions?search=${encodeURIComponent(txSearch)}`,
          'ta',
        ),
      ).data;
      expect(found.map((t: { reference: string }) => t.reference)).toContain(
        mine.reference,
      );
    });
  });

  describe('R-38: what a new organisation still has to set up', () => {
    it('lists each item, done or not, with what is missing', async () => {
      const res = await h.get('/admin/setup-status', 'ta');
      expect(res.status).toBe(200);
      const { complete, items } = h.data(res);
      const item = (key: string) =>
        items.find((i: { key: string }) => i.key === key);
      expect(complete).toBe(false);
      expect(item('warehouses')).toMatchObject({ done: true });
      expect(item('feePolicies')).toMatchObject({ done: true, unpriced: [] });
      expect(item('paymentAccount').done).toBe(false);
      expect(item('referencePrices')).toMatchObject({ done: false });
      // w2 has no desk sign-in and no manager with a PIN.
      expect(item('deskCredentials').warehousesWithout).toEqual([
        { id: h.id.w2, name: expect.any(String) },
      ]);
      expect(
        item('managers').warehousesWithoutManagerWithPin.map(
          (w: { id: string }) => w.id,
        ),
      ).toEqual([h.id.w2]);
      expect((await h.get('/admin/setup-status', 'wm')).status).toBe(403);
    });

    it('says which managers have set a PIN', async () => {
      const res = await h.get('/admin/managers', 'ta');
      const wm = h.data(res).data.find((m: { id: string }) => m.id === h.id.wm);
      expect(wm.pinSet).toBe(true);
      expect(JSON.stringify(h.data(res))).not.toContain('transactionPinHash');
    });
  });

  describe('S-8: creates that are safe to retry', () => {
    const body = () => ({
      clientId: h.id.client,
      commodityId: h.id.maize,
      warehouseId: h.id.w1,
      quantity: 3,
      measurements: { [h.id.moisture]: 11 },
    });
    const deposit = (key: string, b: object = body()) =>
      h.post('/manager/deposits', 'wm', b).set('Idempotency-Key', key);

    it('a retry with the same key gets the first answer, and one deposit', async () => {
      const key = `retry-${h.suffix}-1`;
      const first = await deposit(key);
      const again = await deposit(key);
      expect([first.status, again.status]).toEqual([201, 201]);
      expect(again.headers['idempotency-replayed']).toBe('true');
      expect(h.data(again).receiptId).toBe(h.data(first).receiptId);
      const made = await h.prisma.inventoryEvent.count({
        where: {
          eventType: 'DEPOSIT',
          idempotencyKey: { endsWith: key },
        },
      });
      expect(made).toBe(1);
    });

    it('refuses the same key for a different request', async () => {
      const key = `retry-${h.suffix}-2`;
      expect((await deposit(key)).status).toBe(201);
      const other = await deposit(key, { ...body(), quantity: 4 });
      expect([other.status, other.body.code]).toEqual([
        422,
        'IDEMPOTENCY_KEY_REUSED',
      ]);
    });

    it('refuses a malformed key', async () => {
      const res = await deposit('x');
      expect([res.status, res.body.code]).toEqual([
        400,
        'IDEMPOTENCY_KEY_INVALID',
      ]);
    });
  });

  describe('S-3 and R-51: terms, and the rules the FE reads', () => {
    it('asks for the current terms until they are accepted', async () => {
      const me = async () => h.data(await h.get('/users/me', 'other'));
      expect((await me()).termsAcceptance).toEqual({
        version: '2026-11-01',
        acceptedVersion: null,
        required: true,
      });
      const wrong = await h.post('/users/me/accept-terms', 'other', {
        version: '2025-01-01',
      });
      expect([wrong.status, wrong.body.code]).toEqual([
        400,
        'TERMS_VERSION_MISMATCH',
      ]);
      const ok = await h.post('/users/me/accept-terms', 'other', {
        version: '2026-11-01',
      });
      expect(ok.status).toBe(201);
      expect((await me()).termsAcceptance.required).toBe(false);
      const row = await h.prisma.user.findUnique({
        where: { id: h.id.other },
        select: { termsAcceptedAt: true },
      });
      expect(row.termsAcceptedAt).toBeInstanceOf(Date);
    });

    it('publishes the rules without a sign-in', async () => {
      const res = await h.get('/config/public');
      expect(res.status).toBe(200);
      expect(h.data(res)).toMatchObject({
        currency: 'NGN',
        timeZone: 'Africa/Lagos',
        tradeListingDays: 14,
        depositBackdateDays: 30,
        termsVersion: '2026-11-01',
        sessions: {
          deskHours: 10,
          staffIdleMinutes: 15,
          clientIdleMinutes: 30,
        },
      });
      expect(h.data(res).uploads.CLIENT_DOCUMENT.maxBytes).toBeGreaterThan(0);
    });
  });

  describe("B-13: a client's record opened to another warehouse", () => {
    it('is audited, and the client is told', async () => {
      const res = await h.post(
        `/manager/warehouses/${h.id.w1}/clients/attach`,
        'wm',
        { clientId: h.id.other, reason: 'moved from Lagos' },
      );
      expect(res.status).toBe(201);
      const log = await h.prisma.activityLog.findFirst({
        where: { entityId: h.id.other, action: 'client.attached' },
      });
      expect(log).toMatchObject({ userId: h.id.wm });
      let note = null;
      for (let i = 0; i < 40 && !note; i++) {
        note = await h.prisma.notification.findFirst({
          where: { userId: h.id.other, type: 'CLIENT_ATTACHED' },
        });
        if (!note) await new Promise((r) => setTimeout(r, 50));
      }
      expect(note).not.toBeNull();
    });
  });

  it('R-74: lists only receipts a pledge can be made from', async () => {
    const live = await h.receipt('clientB', {
      tenantId: h.id.tenantB,
      commodityId: h.id.maizeB,
      warehouseId: h.id.wB,
    });
    await h.receipt('clientB', {
      tenantId: h.id.tenantB,
      commodityId: h.id.maizeB,
      warehouseId: h.id.wB,
      status: 'PENDING_APPROVAL',
    });
    const res = await h.get('/receipts?pledgeable=true&limit=100', 'clientB');
    const ids = h.data(res).data.map((r: { id: string }) => r.id);
    expect(ids).toEqual([live.id]);
  });

  describe('B-12: identifiers masked in the client detail', () => {
    beforeAll(async () => {
      await h.prisma.clientProfile.update({
        where: { userId: h.id.client },
        data: { nationalId: '12345678901', bankAccountNumber: '0123456789' },
      });
    });

    it('masks them, and gives them in full, audited, for editing', async () => {
      const detail = h.data(
        await h.get(`/manager/clients/${h.id.client}`, 'wm'),
      );
      expect(detail.kycMasked).toBe(true);
      expect(detail.nationalId).toBe('*******8901');
      expect(detail.bank.accountNumber).toBe('******6789');
      const kyc = await h.get(`/manager/clients/${h.id.client}/kyc`, 'wm');
      expect(h.data(kyc)).toMatchObject({
        nationalId: '12345678901',
        bankAccountNumber: '0123456789',
      });
      const log = await h.prisma.activityLog.findFirst({
        where: { entityId: h.id.client, action: 'client.kyc_viewed' },
      });
      expect(log.userId).toBe(h.id.wm);
    });

    it('an edit that sends the masked values back changes nothing', async () => {
      const res = await h.patch(`/manager/clients/${h.id.client}`, 'wm', {
        nationalId: '*******8901',
        bankAccountNumber: '******6789',
        occupation: 'Farmer',
      });
      expect(res.status).toBe(200);
      const row = await h.prisma.clientProfile.findUnique({
        where: { userId: h.id.client },
        select: { nationalId: true, bankAccountNumber: true, occupation: true },
      });
      expect(row).toEqual({
        nationalId: '12345678901',
        bankAccountNumber: '0123456789',
        occupation: 'Farmer',
      });
    });
  });

  it('OPS-07: health checks for the platform, without a sign-in', async () => {
    expect((await h.get('/health/live')).status).toBe(200);
    const ready = await h.get('/health/ready');
    expect(ready.status).toBe(200);
    expect(ready.body.responseData ?? ready.body).toMatchObject({
      status: 'ok',
    });
    expect((await h.get('/health/redis')).status).toBe(200);
  });

  describe('D-19: codes by text for depositors', () => {
    afterEach(() => {
      delete process.env.SMS_TRANSPORT;
    });

    it('texts a client their code as well as emailing it', async () => {
      process.env.SMS_TRANSPORT = 'log';
      await h.prisma.user.update({
        where: { id: h.id.clientB },
        data: { phoneNumber: '0803 123 4567' },
      });
      const res = await h.post('/me/transactions/request-otp', 'clientB', {
        purpose: 'CHANGE_PASSWORD',
      });
      expect(res.status).toBeLessThan(300);
      expect(h.data(res)).toMatchObject({
        channel: 'email',
        smsTo: '+234803***4567',
      });
    });

    it("doesn't text staff, or anyone while SMS is off", async () => {
      const off = await h.post('/me/transactions/request-otp', 'clientB', {
        purpose: 'CHANGE_PASSWORD',
      });
      expect(h.data(off).smsTo).toBeNull();
      process.env.SMS_TRANSPORT = 'log';
      await h.prisma.user.update({
        where: { id: h.id.ta },
        data: { phoneNumber: '08031234567' },
      });
      const staff = await h.post('/me/transactions/request-otp', 'ta', {
        purpose: 'CHANGE_PASSWORD',
      });
      expect(h.data(staff).smsTo).toBeNull();
    });
  });

  it("B-26: one listing that can't expire doesn't hold up the rest", async () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { TradesService } =
      require('../src/trades/trades.service') as typeof import('../src/trades/trades.service');
    /* eslint-enable @typescript-eslint/no-require-imports */
    // A good listing, made over HTTP, then lapsed.
    const r = await h.receipt('client');
    const listed = await h.post('/trades', 'client', {
      receiptId: r.id,
      quantity: 1,
      pricePerUnit: 1000,
    });
    expect(listed.status).toBe(201);
    const good = h.data(listed).id;
    // A broken one: LISTED, but its receipt holds nothing for it.
    const loose = await h.receipt('client');
    const broken = await h.prisma.trade.create({
      data: {
        tenantId: h.id.tenantA,
        receiptId: loose.id,
        sellerId: h.id.client,
        reference: `T-P3A-${h.suffix}`,
        quantity: '1',
        pricePerUnit: 1000,
        totalPrice: 1000,
        status: 'LISTED',
        expiresAt: new Date(Date.now() - 1000),
      },
    });
    await h.prisma.trade.update({
      where: { id: good },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const result = await h.app.get(TradesService).expireListings();
    expect(result.failed).toContain(broken.id);
    const after = await h.prisma.trade.findUnique({ where: { id: good } });
    expect(after.status).toBe('CANCELLED');
  });

  it('R-68: purges codes, links and sessions a month after they stop working', async () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { RetentionService } =
      require('../src/retention/retention.service') as typeof import('../src/retention/retention.service');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const old = new Date(Date.now() - 31 * 86_400_000);
    const stale = await h.prisma.transactionOtp.create({
      data: {
        userId: h.id.client,
        purpose: 'WITHDRAWAL',
        codeHash: 'x',
        expiresAt: old,
      },
    });
    const fresh = await h.prisma.transactionOtp.create({
      data: {
        userId: h.id.client,
        purpose: 'WITHDRAWAL',
        codeHash: 'y',
        expiresAt: new Date(Date.now() - 86_400_000),
      },
    });
    await h.app.get(RetentionService).purge();
    expect(
      await h.prisma.transactionOtp.findUnique({ where: { id: stale.id } }),
    ).toBeNull();
    expect(
      await h.prisma.transactionOtp.findUnique({ where: { id: fresh.id } }),
    ).not.toBeNull();
  });

  it('INF-03: an abandoned withdrawal is expired, and its client told, once', async () => {
    /* eslint-disable @typescript-eslint/no-require-imports */
    const { WithdrawalsCleanupService } =
      require('../src/withdrawals/withdrawals.cleanup.service') as typeof import('../src/withdrawals/withdrawals.cleanup.service');
    /* eslint-enable @typescript-eslint/no-require-imports */
    const r = await h.receipt('other');
    const w = await h.prisma.withdrawal.create({
      data: {
        reference: `W-P3A-OLD-${h.suffix}`,
        receiptId: r.id,
        clientId: h.id.other,
        tenantId: h.id.tenantA,
        quantity: '1',
        plannedDate: new Date(),
        status: 'PENDING_PAYMENT',
        storageFee: 0,
        handlingFee: 0,
        totalFee: 0,
        createdById: h.id.other,
        createdAt: new Date(Date.now() - 60 * 60_000),
      },
    });
    const job = h.app.get(WithdrawalsCleanupService);
    await job.expirePendingPayment();
    await job.expirePendingPayment();
    const after = await h.prisma.withdrawal.findUnique({ where: { id: w.id } });
    expect(after.status).toBe('REJECTED');
    await new Promise((r) => setTimeout(r, 300));
    const notices = await h.prisma.notification.count({
      where: { relatedEntityId: w.id, type: 'WITHDRAWAL_REJECTED' },
    });
    expect(notices).toBe(1);
  });
});
