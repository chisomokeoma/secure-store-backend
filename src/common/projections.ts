import { Prisma } from '@prisma/client';

/**
 * Warehouse fields any role may see. Excludes the shared desk credential
 * (login email, password hash, rotation state), which only tenant admins
 * manage, through /admin/warehouses.
 */
export const WAREHOUSE_PUBLIC_SELECT = {
  id: true,
  name: true,
  code: true,
  location: true,
  state: true,
  address: true,
  type: true,
  status: true,
  capacityMt: true,
  tenantId: true,
  createdAt: true,
  updatedAt: true,
} as const satisfies Prisma.WarehouseSelect;

/** Identity fields for showing a user next to a record they own or acted on. */
export const USER_SUMMARY_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  email: true,
} as const satisfies Prisma.UserSelect;
