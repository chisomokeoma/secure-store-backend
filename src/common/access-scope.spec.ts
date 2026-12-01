import { UnauthorizedException } from '@nestjs/common';
import {
  heldRowScope,
  ownRowScope,
  ResolveAccessScopePipe,
  tradeScope,
} from './access-scope';

describe('ResolveAccessScopePipe (AZ-04)', () => {
  const assignments = [
    { managerId: 'wm-1', tenantId: 't1', warehouseId: 'w-a' },
    { managerId: 'wm-1', tenantId: 't1', warehouseId: 'w-b' },
    { managerId: 'wm-1', tenantId: 't2', warehouseId: 'w-other' },
  ];
  const findMany = jest.fn(async ({ where }: any) =>
    assignments.filter(
      (a) => a.managerId === where.managerId && a.tenantId === where.tenantId,
    ),
  );
  const pipe = new ResolveAccessScopePipe({
    warehouseManagerAssignment: { findMany },
  } as any);
  const resolve = (roles: string[], activeRole?: string, id = 'wm-1') =>
    pipe.transform({ user: { id, tenantId: 't1', roles }, activeRole });

  it('gives tenant admins the whole organisation', async () => {
    await expect(resolve(['TENANT_ADMIN'])).resolves.toEqual({});
  });

  it("gives a global admin no organisation's records (D-7)", async () => {
    await expect(resolve(['GLOBAL_ADMIN'], undefined, 'ga-1')).resolves.toEqual(
      { clientId: 'ga-1' },
    );
  });

  it("limits a warehouse manager to this organisation's assignments", async () => {
    await expect(resolve(['WAREHOUSE_MANAGER'])).resolves.toEqual({
      warehouseIds: ['w-a', 'w-b'],
    });
    // Only live assignments count.
    expect(findMany.mock.calls[0][0].where.unassignedAt).toBeNull();
  });

  it('gives a manager with no assignment nothing', async () => {
    await expect(
      resolve(['WAREHOUSE_MANAGER'], undefined, 'wm-2'),
    ).resolves.toEqual({ warehouseIds: [] });
  });

  it('limits anyone else to their own records', async () => {
    await expect(resolve(['CLIENT'], undefined, 'c-1')).resolves.toEqual({
      clientId: 'c-1',
    });
    await expect(resolve(['FINANCIER'], undefined, 'f-1')).resolves.toEqual({
      clientId: 'f-1',
    });
  });

  it('follows X-Active-Role down, never up', async () => {
    await expect(
      resolve(['TENANT_ADMIN', 'WAREHOUSE_MANAGER'], 'WAREHOUSE_MANAGER'),
    ).resolves.toEqual({ warehouseIds: ['w-a', 'w-b'] });
    await expect(resolve(['CLIENT'], 'TENANT_ADMIN', 'c-1')).resolves.toEqual({
      clientId: 'c-1',
    });
  });

  it('fails closed without a user', async () => {
    await expect(pipe.transform({})).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    await expect(
      pipe.transform({ user: { id: 'u', roles: ['TENANT_ADMIN'] } }),
    ).rejects.toBeInstanceOf(UnauthorizedException);
  });
});

describe('scope filters', () => {
  it('filter rows by client and by warehouse', () => {
    expect(ownRowScope({})).toEqual({});
    expect(ownRowScope({ clientId: 'c' })).toEqual({ clientId: 'c' });
    expect(ownRowScope({ warehouseIds: [] })).toEqual({
      warehouseId: { in: [] },
    });
    expect(heldRowScope({ warehouseIds: ['w'] })).toEqual({
      receipt: { warehouseId: { in: ['w'] } },
    });
    expect(tradeScope({ clientId: 'c' })).toEqual({
      OR: [{ sellerId: 'c' }, { buyerId: 'c' }],
    });
  });
});
