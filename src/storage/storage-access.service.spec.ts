import { NotFoundException } from '@nestjs/common';
import { StorageAccessService } from './storage-access.service';

/**
 * SEC-07: who may read a stored file. The fake database answers the same
 * `endsWith` lookups the service makes, over a small two-organisation world.
 */
describe('StorageAccessService', () => {
  const base = 'https://api.example.test/store/v1/files/';
  const TA = 'tenant-a';
  const TB = 'tenant-b';
  const PLATFORM = 'tenant-platform';

  const key = {
    clientPhoto: `profile-photos/${TA}/2026-09/client-a1.jpg`,
    clientId: `id-documents/${TA}/2026-09/id-a1.pdf`,
    clientDoc: `client-documents/${TA}/2026-09/cac-a1.pdf`,
    wmPhoto: `profile-photos/${TA}/2026-09/wm-a.jpg`,
    bankUserPhoto: `profile-photos/${PLATFORM}/2026-09/bank-1.jpg`,
    gaPhoto: `profile-photos/${PLATFORM}/2026-09/ga.jpg`,
    bankLogo: `warehouse-photos/${PLATFORM}/2026-09/logo-1.png`,
    licence: `license-docs/${PLATFORM}/2026-09/licence-1.pdf`,
    agreement: `agreement-docs/${PLATFORM}/2026-09/agreement-1.pdf`,
    courtOrder: `court-orders/${PLATFORM}/2026-09/order-1.pdf`,
    unreferencedA: `client-documents/${TA}/2026-09/draft.pdf`,
    unreferencedForA1: `id-documents/${TA}/client-a1/2026-09/draft.pdf`,
  };

  const user = (
    id: string,
    tenantId: string,
    role: string,
    extra: { financierOrgId?: string; profilePhotoUrl?: string } = {},
  ) => ({
    id,
    tenantId,
    financierOrgId: extra.financierOrgId ?? null,
    profilePhotoUrl: extra.profilePhotoUrl ?? null,
    roles: [{ role: { name: role } }],
  });

  const db = {
    user: [
      user('client-a1', TA, 'CLIENT', {
        profilePhotoUrl: base + key.clientPhoto,
      }),
      user('client-a2', TA, 'CLIENT'),
      user('wm-a', TA, 'WAREHOUSE_MANAGER', {
        profilePhotoUrl: base + key.wmPhoto,
      }),
      user('ta-a', TA, 'TENANT_ADMIN'),
      user('ta-b', TB, 'TENANT_ADMIN'),
      user('wm-b', TB, 'WAREHOUSE_MANAGER'),
      user('client-b', TB, 'CLIENT'),
      // Put another organisation's file on their own record.
      user('client-b2', TB, 'CLIENT', {
        profilePhotoUrl: base + key.clientPhoto,
      }),
      user('bank-1', PLATFORM, 'FINANCIER', {
        financierOrgId: 'org-1',
        profilePhotoUrl: base + key.bankUserPhoto,
      }),
      user('bank-2', PLATFORM, 'FINANCIER', { financierOrgId: 'org-2' }),
      user('ga', PLATFORM, 'GLOBAL_ADMIN', {
        profilePhotoUrl: base + key.gaPhoto,
      }),
    ],
    clientProfile: [
      {
        tenantId: TA,
        userId: 'client-a1',
        profilePhotoUrl: base + key.clientPhoto,
        idDocumentUrl: base + key.clientId,
      },
    ],
    clientDocument: [
      {
        tenantId: TA,
        url: base + key.clientDoc,
        clientProfile: { tenantId: TA, userId: 'client-a1' },
      },
      {
        tenantId: TB,
        url: base + key.clientDoc,
        clientProfile: { tenantId: TB, userId: 'client-b' },
      },
    ],
    financierOrg: [
      {
        id: 'org-1',
        logoUrl: base + key.bankLogo,
        licenseDocUrl: base + key.licence,
      },
      { id: 'org-2', logoUrl: null, licenseDocUrl: null },
    ],
    tenant: [{ id: TA, logoUrl: null }],
    warehouseLink: [
      {
        tenantId: PLATFORM,
        financierOrgId: 'org-1',
        agreementDocUrl: base + key.agreement,
        warehouse: { tenantId: TA },
      },
    ],
    forceRelease: [
      {
        courtOrderDocUrl: base + key.courtOrder,
        lien: { tenantId: TA, financierOrgId: 'org-1', clientId: 'client-a1' },
      },
    ],
  };

  const matches = (row: any, where: any): boolean =>
    Object.entries(where).every(([field, cond]: [string, any]) => {
      if (field === 'OR') return cond.some((w: any) => matches(row, w));
      const value = row[field];
      if (cond && typeof cond === 'object' && 'endsWith' in cond) {
        return typeof value === 'string' && value.endsWith(cond.endsWith);
      }
      return value === cond;
    });
  const table = (rows: any[]) => ({
    findMany: async ({ where }: any) => rows.filter((r) => matches(r, where)),
    findFirst: async ({ where }: any) =>
      rows.find((r) => matches(r, where)) ?? null,
    findUnique: async ({ where }: any) =>
      rows.find((r) => matches(r, where)) ?? null,
  });
  const prisma = Object.fromEntries(
    Object.entries(db).map(([model, rows]) => [model, table(rows)]),
  );
  const service = new StorageAccessService(prisma as any);

  const reader = (id: string, roles?: string[]) => {
    const u = db.user.find((x) => x.id === id)!;
    return {
      id,
      tenantId: u.tenantId,
      roles: roles ?? u.roles.map((r) => r.role.name),
    };
  };
  const canRead = (id: string, k: string, roles?: string[]) =>
    service.canRead(reader(id, roles), k);

  it.each([
    ['a global admin, any file', 'ga', key.clientId],
    ['a client, their own photo', 'client-a1', key.clientPhoto],
    ['a client, their own ID', 'client-a1', key.clientId],
    ['a client, their own document', 'client-a1', key.clientDoc],
    ['a manager, a client ID in their organisation', 'wm-a', key.clientId],
    [
      'a tenant admin, a client document in their organisation',
      'ta-a',
      key.clientDoc,
    ],
    [
      'a client, the photo of a manager in their organisation',
      'client-a2',
      key.wmPhoto,
    ],
    ['anyone, a global admin photo', 'client-b', key.gaPhoto],
    ['a bank user, a colleague photo', 'bank-1', key.bankUserPhoto],
    ['any tenant admin, a bank user photo', 'ta-b', key.bankUserPhoto],
    ['anyone, a bank logo', 'client-b', key.bankLogo],
    ['the bank, its licence', 'bank-1', key.licence],
    ['a tenant admin, a bank licence', 'ta-b', key.licence],
    ['the bank, its agreement', 'bank-1', key.agreement],
    ['a tenant admin of the warehouse, the agreement', 'ta-a', key.agreement],
    ['the lien client, the court order', 'client-a1', key.courtOrder],
    ['the lien bank, the court order', 'bank-1', key.courtOrder],
    ['a tenant admin of the lien, the court order', 'ta-a', key.courtOrder],
    [
      'a manager, an unreferenced upload in their organisation',
      'wm-a',
      key.unreferencedA,
    ],
    [
      'the subject user, an unreferenced upload about them',
      'client-a1',
      key.unreferencedForA1,
    ],
  ])('allows %s', async (_label, id, k) => {
    await expect(canRead(id, k)).resolves.toBe(true);
  });

  it.each([
    ['a client, another client photo', 'client-a2', key.clientPhoto],
    ['a client, another client ID', 'client-a2', key.clientId],
    ['a client, another client document', 'client-a2', key.clientDoc],
    ['staff of another organisation, a client ID', 'wm-b', key.clientId],
    [
      'a tenant admin of another organisation, a client document',
      'ta-b',
      key.clientDoc,
    ],
    ['a bank user, a client ID', 'bank-1', key.clientId],
    [
      'a client who put the file on their own record in another organisation',
      'client-b',
      key.clientDoc,
    ],
    [
      'a client who made the file their own photo in another organisation',
      'client-b2',
      key.clientPhoto,
    ],
    [
      'a client of another organisation, a manager photo',
      'client-b',
      key.wmPhoto,
    ],
    ['another bank, a bank user photo', 'bank-2', key.bankUserPhoto],
    ['a client, a bank licence', 'client-a1', key.licence],
    ['another bank, the licence', 'bank-2', key.licence],
    ['another bank, the agreement', 'bank-2', key.agreement],
    [
      'a tenant admin of another organisation, the agreement',
      'ta-b',
      key.agreement,
    ],
    ['a manager, the agreement', 'wm-a', key.agreement],
    ['another client, the court order', 'client-a2', key.courtOrder],
    ['another bank, the court order', 'bank-2', key.courtOrder],
    ['a manager, the court order', 'wm-a', key.courtOrder],
    ['another organisation, an unreferenced upload', 'ta-b', key.unreferencedA],
    [
      'a client, an unreferenced upload about someone else',
      'client-a2',
      key.unreferencedForA1,
    ],
    ['anyone, an unknown prefix', 'ta-a', `secrets/${TA}/2026-09/x.pdf`],
    ['anyone, a key that is too short', 'ta-a', `client-documents/${TA}/x.pdf`],
    [
      'anyone, a key that is too long',
      'ta-a',
      `client-documents/${TA}/a/b/2026-09/x.pdf`,
    ],
  ])('refuses %s', async (_label, id, k) => {
    await expect(canRead(id, k)).resolves.toBe(false);
  });

  it('uses the roles narrowed by X-Active-Role', async () => {
    // A tenant admin who is also a client, acting as the client, is not staff.
    await expect(canRead('ta-a', key.clientDoc, ['CLIENT'])).resolves.toBe(
      false,
    );
  });

  it('refuses with a 404, like a missing file', async () => {
    await expect(
      service.assertCanRead(reader('client-a2'), key.clientId),
    ).rejects.toBeInstanceOf(NotFoundException);
  });
});
