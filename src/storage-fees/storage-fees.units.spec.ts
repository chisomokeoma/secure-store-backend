import { endOfPlannedDay, StorageFeesService } from './storage-fees.service';

describe('Storage fees for every unit (FLOW-11)', () => {
  const fees = new StorageFeesService({
    storageFeePolicy: { findFirst: async () => null },
  } as any);
  const deposit = new Date('2026-09-01T00:00:00Z');
  const tenDaysLater = new Date('2026-09-11T00:00:00Z');
  const perMtDay = { feeType: 'PER_MT_PER_DAY' as const, rate: 100 };
  const perBagWeek = { feeType: 'PER_BAG_PER_WEEK' as const, rate: 50 };
  const fee = (
    policy: { feeType: any; rate: number; gracePeriodDays?: number },
    qty: number,
    unit: any,
    bagKg?: number,
    densityKgPerLitre?: number,
  ) =>
    Number(
      fees.calculateFee(
        policy,
        qty,
        { unit, bagWeightKg: bagKg, densityKgPerLitre },
        deposit,
        tenDaysLater,
      ),
    );
  const mismatch = { response: { code: 'FEE_POLICY_UNIT_MISMATCH' } };
  const thrown = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e;
    }
    throw new Error('expected a throw');
  };

  it('prices weight units per tonne', () => {
    expect(fee(perMtDay, 2, 'METRIC_TON')).toBe(2000);
    expect(fee(perMtDay, 500, 'KILOGRAM')).toBe(500);
    expect(fee(perMtDay, 20, 'BAG', 50)).toBe(1000);
  });

  it('prices litres by the commodity density', () => {
    // 1,000 L at 0.9 kg/L is 0.9 t.
    expect(fee(perMtDay, 1000, 'LITRE', undefined, 0.9)).toBeCloseTo(900);
    expect(thrown(() => fee(perMtDay, 1000, 'LITRE'))).toMatchObject(mismatch);
  });

  it('refuses to price units and metres by weight', () => {
    expect(thrown(() => fee(perMtDay, 5, 'UNIT'))).toMatchObject(mismatch);
    expect(thrown(() => fee(perBagWeek, 5, 'METER', 50))).toMatchObject(
      mismatch,
    );
    expect(fee({ feeType: 'FLAT_RATE', rate: 700 }, 5, 'UNIT')).toBe(700);
  });

  it('counts bags directly, and needs a bag weight for anything else', () => {
    // 10 days is 2 weeks.
    expect(fee(perBagWeek, 4, 'BAG')).toBe(400);
    expect(fee(perBagWeek, 100, 'KILOGRAM', 50)).toBe(200);
    // Used to divide by a 1 kg "bag".
    expect(thrown(() => fee(perBagWeek, 100, 'KILOGRAM'))).toMatchObject(
      mismatch,
    );
  });

  it('works in exact decimals, to 2 places (DATA-01)', () => {
    // 100 kg at 0.3 a tonne-day for 10 days: 0.3 exactly, not 0.30000000000000004.
    const exact = fees.calculateFee(
      { feeType: 'PER_MT_PER_DAY', rate: 0.3 },
      100,
      { unit: 'KILOGRAM' },
      deposit,
      tenDaysLater,
    );
    expect(exact.toString()).toBe('0.3');
    // Rounded half up to kobo.
    const third = fees.calculateFee(
      { feeType: 'PER_MT_PER_DAY', rate: 1 },
      1,
      { unit: 'KILOGRAM' },
      deposit,
      new Date('2026-09-06T00:00:00Z'),
    );
    expect(third.toFixed(2)).toBe('0.01');
  });

  describe('grace and late penalty (FEE-02, decision D-6)', () => {
    it('makes the first grace days free', () => {
      // 10 days, 3 free: 7 billed.
      expect(fee({ ...perMtDay, gracePeriodDays: 3 }, 2, 'METRIC_TON')).toBe(
        1400,
      );
      // 10 days, 3 free: 7 days is one week.
      expect(fee({ ...perBagWeek, gracePeriodDays: 3 }, 4, 'BAG')).toBe(200);
      expect(fee({ ...perMtDay, gracePeriodDays: 30 }, 2, 'METRIC_TON')).toBe(
        0,
      );
      // A flat rate doesn't grow with time, so grace doesn't change it.
      expect(
        fee(
          { feeType: 'FLAT_RATE', rate: 700, gracePeriodDays: 30 },
          5,
          'UNIT',
        ),
      ).toBe(700);
    });

    const terms = { ...perMtDay, gracePeriodDays: 0, latePenaltyPct: 10 };
    const late = (collectedAt: string, t: any = terms) =>
      Number(
        fees.lateFee(
          t,
          2,
          { unit: 'METRIC_TON' },
          deposit,
          tenDaysLater,
          new Date(collectedAt),
        ),
      );

    it('charges storage after the paid-for period, plus the penalty', () => {
      // 3 more days of 2 t at 100: 600, plus 10%.
      expect(late('2026-09-14T00:00:00Z')).toBe(660);
      // A started day counts.
      expect(late('2026-09-11T00:00:01Z')).toBe(220);
    });

    it('charges nothing on time, and nothing more on a flat rate', () => {
      expect(late('2026-09-11T00:00:00Z')).toBe(0);
      expect(late('2026-09-05T00:00:00Z')).toBe(0);
      expect(
        late('2026-10-30T00:00:00Z', {
          feeType: 'FLAT_RATE',
          rate: 700,
          latePenaltyPct: 10,
        }),
      ).toBe(0);
    });

    it('locks through the end of the planned day', () => {
      expect(endOfPlannedDay(new Date('2026-10-01')).toISOString()).toBe(
        '2026-10-02T00:00:00.000Z',
      );
      expect(
        endOfPlannedDay(new Date('2026-10-01T15:30:00Z')).toISOString(),
      ).toBe('2026-10-02T00:00:00.000Z');
    });
  });

  it('blocks with a code when no policy applies', async () => {
    await expect(fees.resolvePolicy('t', 'w', 'c')).rejects.toMatchObject({
      response: { code: 'STORAGE_FEE_POLICY_MISSING' },
    });
  });
});
