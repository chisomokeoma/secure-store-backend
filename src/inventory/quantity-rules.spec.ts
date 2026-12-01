import { Prisma } from '@prisma/client';
import {
  assertLedgerQuantity,
  assertQuantityForUnit,
  InsufficientQuantityException,
  QuantityPrecisionException,
} from './inventory.types';

const D = (v: Prisma.Decimal.Value) => new Prisma.Decimal(v);

describe('quantity rules (INT-03)', () => {
  it('accepts up to 3 decimal places', () => {
    expect(() => assertLedgerQuantity(D('10.125'))).not.toThrow();
    expect(() => assertLedgerQuantity(D('0.001'))).not.toThrow();
  });

  it('refuses a 4th decimal place instead of rounding it', () => {
    // 0.0005 would be stored as 0.001 in one child and 10.000 in the
    // remainder: 1,000 hold/release cycles turned 10.000 into 11.000.
    expect(() => assertLedgerQuantity(D('0.0005'))).toThrow(
      QuantityPrecisionException,
    );
    expect(() => assertLedgerQuantity(D('10.0001'))).toThrow(
      QuantityPrecisionException,
    );
  });

  it('refuses zero, negative and non-finite quantities', () => {
    for (const v of ['0', '-1', 'NaN', 'Infinity']) {
      expect(() => assertLedgerQuantity(D(v))).toThrow(
        InsufficientQuantityException,
      );
    }
  });

  it('refuses float noise from arithmetic on numbers', () => {
    expect(() => assertQuantityForUnit(0.1 + 0.2, 'METRIC_TON')).toThrow(
      QuantityPrecisionException,
    );
  });

  it('requires whole numbers for bags and units', () => {
    expect(assertQuantityForUnit(12, 'BAG').toString()).toBe('12');
    expect(() => assertQuantityForUnit('1.5', 'BAG')).toThrow(
      QuantityPrecisionException,
    );
    expect(() => assertQuantityForUnit('2.25', 'UNIT')).toThrow(
      QuantityPrecisionException,
    );
    expect(assertQuantityForUnit('1.5', 'KILOGRAM').toString()).toBe('1.5');
  });

  it('carries a code the FE can branch on', () => {
    try {
      assertQuantityForUnit('1.5', 'BAG');
      throw new Error('expected a refusal');
    } catch (e) {
      expect((e as QuantityPrecisionException).getResponse()).toMatchObject({
        code: 'QUANTITY_PRECISION',
      });
    }
  });
});
