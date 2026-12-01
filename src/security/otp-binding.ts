import { Prisma } from '@prisma/client';

type Amount = Prisma.Decimal | number | string;

/**
 * What a depositor's code for an action a manager takes for them approves
 * (AZ-08): the receipt, and the terms the code's email told them — the
 * quantity of a withdrawal, the price of a listing, the amount of a loan.
 * The code is stored against this and looked up by it, so a manager can't
 * spend it on another quantity or price.
 */
export function onBehalfBinding(
  receiptId: string,
  terms: { quantity?: Amount; pricePerUnit?: Amount; amount?: Amount },
): string {
  const parts = [receiptId];
  if (terms.quantity !== undefined) {
    parts.push(`quantity=${new Prisma.Decimal(terms.quantity).toString()}`);
  }
  if (terms.pricePerUnit !== undefined) {
    parts.push(
      `pricePerUnit=${new Prisma.Decimal(terms.pricePerUnit).toFixed(2)}`,
    );
  }
  if (terms.amount !== undefined) {
    parts.push(`amount=${new Prisma.Decimal(terms.amount).toFixed(2)}`);
  }
  return parts.join('|');
}
