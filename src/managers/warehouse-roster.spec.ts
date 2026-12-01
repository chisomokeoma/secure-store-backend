import { BadRequestException } from '@nestjs/common';
import {
  addManagersToWarehouse,
  addWarehousesToManager,
  removeManagerFromWarehouse,
} from './warehouse-roster';

type Row = { id: string; unassignedAt: Date | null } | null;

function fakeDb(opts: {
  validManagerIds: string[];
  rows?: Record<string, Row>; // keyed by `${warehouseId}:${managerId}`
  warehouseCount?: number;
}) {
  const rows = opts.rows ?? {};
  return {
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.id.in as string[])
          .filter((id) => opts.validManagerIds.includes(id))
          .map((id) => ({ id })),
      ),
    },
    warehouse: {
      count: jest.fn(async () => opts.warehouseCount ?? 0),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    userSession: {
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    warehouseManagerAssignment: {
      findMany: jest.fn(async ({ where }: any) =>
        (where.managerId.in as string[])
          .filter((managerId) => {
            const row = rows[`${where.warehouseId}:${managerId}`];
            return row && !row.unassignedAt;
          })
          .map((managerId) => ({ managerId })),
      ),
      findUnique: jest.fn(
        async ({ where }: any) =>
          rows[
            `${where.warehouseId_managerId.warehouseId}:${where.warehouseId_managerId.managerId}`
          ] ?? null,
      ),
      findFirst: jest.fn(async () => ({ id: 'a-1' })),
      update: jest.fn(async (args: any) => ({ id: args.where.id })),
      create: jest.fn(async (args: any) => args.data),
    },
  };
}

describe('warehouse roster', () => {
  it('refuses anyone who is not an active warehouse manager of the tenant', async () => {
    const db = fakeDb({ validManagerIds: ['m1'] });
    await expect(
      addManagersToWarehouse(db as any, {
        tenantId: 't1',
        warehouseId: 'w1',
        managerIds: ['m1', 'other-tenant-user'],
        assignedBy: 'ta',
      }),
    ).rejects.toMatchObject({
      response: {
        code: 'INVALID_MANAGER_IDS',
        invalidIds: ['other-tenant-user'],
      },
    });
    expect(db.warehouseManagerAssignment.create).not.toHaveBeenCalled();
  });

  it('reactivates a previously removed assignment instead of inserting a duplicate', async () => {
    const db = fakeDb({
      validManagerIds: ['m1'],
      rows: { 'w1:m1': { id: 'row-1', unassignedAt: new Date() } },
    });
    const result = await addManagersToWarehouse(db as any, {
      tenantId: 't1',
      warehouseId: 'w1',
      managerIds: ['m1'],
      assignedBy: 'ta',
    });
    expect(result).toEqual({ assigned: 1, alreadyAssigned: 0 });
    expect(db.warehouseManagerAssignment.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'row-1' },
        data: expect.objectContaining({ unassignedAt: null, assignedBy: 'ta' }),
      }),
    );
    expect(db.warehouseManagerAssignment.create).not.toHaveBeenCalled();
    expect(db.warehouse.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['w1'] } },
      data: { mustChangePassword: true },
    });
  });

  it('leaves rostered managers alone even if they are no longer active', async () => {
    // The edit form re-sends the whole roster; a suspended manager still on
    // it must not make an unrelated save (a rename) fail.
    const db = fakeDb({
      validManagerIds: ['m2'],
      rows: { 'w1:m1': { id: 'row-1', unassignedAt: null } },
    });
    const result = await addManagersToWarehouse(db as any, {
      tenantId: 't1',
      warehouseId: 'w1',
      managerIds: ['m1', 'm2'],
      assignedBy: 'ta',
    });
    expect(result).toEqual({ assigned: 1, alreadyAssigned: 1 });
    expect(db.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ['m2'] } }),
      }),
    );
  });

  it('does not rotate the desk password when nothing changed', async () => {
    const db = fakeDb({
      validManagerIds: ['m1'],
      rows: { 'w1:m1': { id: 'row-1', unassignedAt: null } },
    });
    const result = await addManagersToWarehouse(db as any, {
      tenantId: 't1',
      warehouseId: 'w1',
      managerIds: ['m1'],
      assignedBy: 'ta',
    });
    expect(result).toEqual({ assigned: 0, alreadyAssigned: 1 });
    expect(db.warehouse.updateMany).not.toHaveBeenCalled();
  });

  it('assigns a manager to warehouses of their own tenant only', async () => {
    const db = fakeDb({ validManagerIds: ['m1'], warehouseCount: 1 });
    await expect(
      addWarehousesToManager(db as any, {
        tenantId: 't1',
        managerId: 'm1',
        warehouseIds: ['w1', 'w-foreign'],
        assignedBy: 'ta',
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('rotates the desk password and ends desk sessions when a manager is removed', async () => {
    const db = fakeDb({ validManagerIds: [] });
    await removeManagerFromWarehouse(db as any, {
      tenantId: 't1',
      managerId: 'm1',
      warehouseId: 'w1',
    });
    expect(db.warehouse.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['w1'] } },
      data: { mustChangePassword: true },
    });
    expect(db.userSession.updateMany).toHaveBeenCalledWith({
      where: { warehouseId: { in: ['w1'] }, kind: 'DESK', revokedAt: null },
      data: {
        revokedAt: expect.any(Date),
        revokedReason: 'DESK_ROSTER_CHANGED',
      },
    });
  });
});
