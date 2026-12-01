import { Prisma } from '@prisma/client';

/**
 * A stored decimal as a JSON number. Withdrawal, trade and loan amounts are
 * exact decimals in the database (DATA-01) but still go out as numbers, as
 * the FE reads them, until the wire format changes to strings (API-03).
 */
export function toNum(value: Prisma.Decimal | number): number;
export function toNum(
  value: Prisma.Decimal | number | null | undefined,
): number | null;
export function toNum(value: Prisma.Decimal | number | null | undefined) {
  return value === null || value === undefined ? null : Number(value);
}
