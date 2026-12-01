import { BadRequestException } from '@nestjs/common';
import { StorageService } from './storage.service';

describe('StorageService upload checks', () => {
  const base = 'https://api.example.test/store/v1';
  const tenant = 'tenant-1';
  const originalBase = process.env.STORAGE_PUBLIC_BASE_URL;
  let exists: jest.Mock;
  let findFirst: jest.Mock;
  let service: StorageService;

  beforeEach(() => {
    process.env.STORAGE_PUBLIC_BASE_URL = base;
    exists = jest.fn(async () => true);
    findFirst = jest.fn(async () => ({ id: 'u' }));
    service = new StorageService(
      { exists } as any,
      { user: { findFirst } } as any,
    );
  });
  afterAll(() => {
    process.env.STORAGE_PUBLIC_BASE_URL = originalBase;
  });

  const url = (key: string) => `${base}/files/${key}`;
  const agreement = `agreement-docs/${tenant}/2026-09/abc.pdf`;

  it('accepts a file this platform issued, of the right kind, from the caller tenant', async () => {
    await expect(
      service.assertOwnedUpload(url(agreement), {
        kinds: ['AGREEMENT_DOC'],
        tenantId: tenant,
      }),
    ).resolves.toBe(agreement);
  });

  it.each([
    ['an off-platform URL', 'https://attacker.example/a.pdf'],
    ['a different kind', url(`court-orders/${tenant}/2026-09/abc.pdf`)],
    ['another tenant', url('agreement-docs/tenant-2/2026-09/abc.pdf')],
    ['a traversal segment', url(`agreement-docs/${tenant}/../x/abc.pdf`)],
    ['a malformed key', url('agreement-docs')],
    ['free text', 'n/a'],
  ])('refuses %s', async (_label, value) => {
    await expect(
      service.assertOwnedUpload(value, {
        kinds: ['AGREEMENT_DOC'],
        tenantId: tenant,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('refuses a URL whose object does not exist', async () => {
    exists.mockResolvedValue(false);
    await expect(
      service.assertOwnedUpload(url(agreement), {
        kinds: ['AGREEMENT_DOC'],
        tenantId: tenant,
      }),
    ).rejects.toMatchObject({ response: { code: 'FILE_NOT_FOUND' } });
  });

  it('treats optional document fields as keep / clear / validate', async () => {
    const opts = { kinds: ['LICENSE_DOC' as const], tenantId: tenant };
    await expect(
      service.acceptDocumentUrl(undefined, opts),
    ).resolves.toBeUndefined();
    await expect(service.acceptDocumentUrl('', opts)).resolves.toBeNull();
    await expect(service.acceptDocumentUrl(null, opts)).resolves.toBeNull();
    await expect(
      service.acceptDocumentUrl('https://elsewhere.test/x.pdf', opts),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('leaves an unchanged stored link alone on update, even a legacy one', async () => {
    const legacy = 'https://old-cdn.example/license.pdf';
    await expect(
      service.acceptDocumentUrl(legacy, {
        kinds: ['LICENSE_DOC'],
        tenantId: tenant,
        current: legacy,
      }),
    ).resolves.toBeUndefined();
    await expect(
      service.acceptDocumentUrl('https://old-cdn.example/other.pdf', {
        kinds: ['LICENSE_DOC'],
        tenantId: tenant,
        current: legacy,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('only accepts a subjectUserId of a user in the same organisation', async () => {
    await expect(
      service.assertSubjectUser('../../tenant-2', tenant),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(findFirst).not.toHaveBeenCalled();

    findFirst.mockResolvedValue(null);
    await expect(
      service.assertSubjectUser('3f0c6c2e-7b1a-4c1e-9d2a-1b2c3d4e5f60', tenant),
    ).rejects.toBeInstanceOf(BadRequestException);
  });
});
