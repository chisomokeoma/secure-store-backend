import { BadRequestException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { endDeskSessionsIn } from '../sessions/sessions.service';

/**
 * The single place that changes who is on a warehouse's manager roster.
 * Both admin screens (warehouse-centric and manager-centric) go through
 * these functions so the rules can't drift apart:
 *
 *  - Only active WAREHOUSE_MANAGER users of the warehouse's own tenant can
 *    be rostered. The desk sign-in issues a session in the manager's tenant,
 *    so rostering anyone else would hand out sessions across tenants.
 *  - (warehouseId, managerId) is unique and removal is a soft delete, so a
 *    returning manager reactivates their old row instead of inserting a
 *    duplicate.
 *  - Any change to a roster forces the shared desk password to rotate on the
 *    next sign-in, so people who leave the roster lose the credential and
 *    people who join don't inherit it.
 *
 * Pass the transaction you're in; pass the root client otherwise.
 */
type Db = Prisma.TransactionClient;

export async function assertAssignableManagers(
  db: Db,
  tenantId: string,
  managerIds: string[],
): Promise<void> {
  const unique = [...new Set(managerIds)];
  if (unique.length === 0) return;
  const valid = await db.user.findMany({
    where: {
      id: { in: unique },
      tenantId,
      status: 'ACTIVE',
      roles: { some: { role: { name: 'WAREHOUSE_MANAGER' } } },
    },
    select: { id: true },
  });
  if (valid.length !== unique.length) {
    const ok = new Set(valid.map((u) => u.id));
    throw new BadRequestException({
      code: 'INVALID_MANAGER_IDS',
      message:
        'Every manager must be an active warehouse manager in this organisation.',
      invalidIds: unique.filter((id) => !ok.has(id)),
    });
  }
}

async function assertTenantWarehouses(
  db: Db,
  tenantId: string,
  warehouseIds: string[],
): Promise<void> {
  const unique = [...new Set(warehouseIds)];
  if (unique.length === 0) return;
  const count = await db.warehouse.count({
    where: { id: { in: unique }, tenantId },
  });
  if (count !== unique.length) {
    throw new BadRequestException(
      'One or more warehouse IDs are invalid or do not belong to this organisation.',
    );
  }
}

/** Activate one (warehouse, manager) pair. Returns true if the roster changed. */
async function activateAssignment(
  db: Db,
  args: {
    tenantId: string;
    warehouseId: string;
    managerId: string;
    assignedBy: string;
  },
): Promise<boolean> {
  const row = await db.warehouseManagerAssignment.findUnique({
    where: {
      warehouseId_managerId: {
        warehouseId: args.warehouseId,
        managerId: args.managerId,
      },
    },
    select: { id: true, unassignedAt: true },
  });
  if (row && !row.unassignedAt) return false;
  if (row) {
    await db.warehouseManagerAssignment.update({
      where: { id: row.id },
      data: {
        unassignedAt: null,
        assignedAt: new Date(),
        assignedBy: args.assignedBy,
      },
    });
  } else {
    await db.warehouseManagerAssignment.create({ data: args });
  }
  return true;
}

async function forceDeskPasswordRotation(
  db: Db,
  warehouseIds: string[],
): Promise<void> {
  if (warehouseIds.length === 0) return;
  await db.warehouse.updateMany({
    where: { id: { in: warehouseIds } },
    data: { mustChangePassword: true },
  });
  // Whoever is signed in at those desks signs in again (AUTH-01).
  await endDeskSessionsIn(db, warehouseIds, 'DESK_ROSTER_CHANGED');
}

/**
 * Warehouse-centric: put several managers on one warehouse. Managers already
 * on this roster are left as they are, whatever their status now: the edit
 * form sends the whole current roster back on every save, and a rostered
 * manager who has since been suspended must not block unrelated edits.
 */
export async function addManagersToWarehouse(
  db: Db,
  args: {
    tenantId: string;
    warehouseId: string;
    managerIds: string[];
    assignedBy: string;
  },
): Promise<{ assigned: number; alreadyAssigned: number }> {
  const requested = [...new Set(args.managerIds)];
  const rostered = await db.warehouseManagerAssignment.findMany({
    where: {
      warehouseId: args.warehouseId,
      managerId: { in: requested },
      unassignedAt: null,
    },
    select: { managerId: true },
  });
  const onRoster = new Set(rostered.map((a) => a.managerId));
  const managerIds = requested.filter((id) => !onRoster.has(id));
  await assertAssignableManagers(db, args.tenantId, managerIds);
  let assigned = 0;
  for (const managerId of managerIds) {
    const changed = await activateAssignment(db, {
      tenantId: args.tenantId,
      warehouseId: args.warehouseId,
      managerId,
      assignedBy: args.assignedBy,
    });
    if (changed) assigned += 1;
  }
  if (assigned > 0) await forceDeskPasswordRotation(db, [args.warehouseId]);
  return { assigned, alreadyAssigned: requested.length - assigned };
}

/** Manager-centric: put one manager on several warehouses. */
export async function addWarehousesToManager(
  db: Db,
  args: {
    tenantId: string;
    managerId: string;
    warehouseIds: string[];
    assignedBy: string;
  },
): Promise<{ assigned: number; alreadyAssigned: number }> {
  const warehouseIds = [...new Set(args.warehouseIds)];
  await assertAssignableManagers(db, args.tenantId, [args.managerId]);
  await assertTenantWarehouses(db, args.tenantId, warehouseIds);
  const changed: string[] = [];
  for (const warehouseId of warehouseIds) {
    if (
      await activateAssignment(db, {
        tenantId: args.tenantId,
        warehouseId,
        managerId: args.managerId,
        assignedBy: args.assignedBy,
      })
    ) {
      changed.push(warehouseId);
    }
  }
  await forceDeskPasswordRotation(db, changed);
  return {
    assigned: changed.length,
    alreadyAssigned: warehouseIds.length - changed.length,
  };
}

/** Take one manager off one warehouse's roster. */
export async function removeManagerFromWarehouse(
  db: Db,
  args: { tenantId: string; managerId: string; warehouseId: string },
) {
  const assignment = await db.warehouseManagerAssignment.findFirst({
    where: {
      managerId: args.managerId,
      warehouseId: args.warehouseId,
      tenantId: args.tenantId,
      unassignedAt: null,
    },
    select: { id: true },
  });
  if (!assignment) throw new NotFoundException('Active assignment not found');
  const updated = await db.warehouseManagerAssignment.update({
    where: { id: assignment.id },
    data: { unassignedAt: new Date() },
  });
  await forceDeskPasswordRotation(db, [args.warehouseId]);
  return updated;
}
