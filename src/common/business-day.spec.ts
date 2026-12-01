import {
  addDays,
  businessDate,
  endOfBusinessDay,
  rangeEnd,
  rangeStart,
} from './business-day';

describe('business days (Lagos)', () => {
  it('gives the Lagos date, an hour ahead of UTC', () => {
    expect(businessDate(new Date('2026-10-31T22:59:59Z'))).toBe('2026-10-31');
    expect(businessDate(new Date('2026-10-31T23:00:00Z'))).toBe('2026-11-01');
  });

  it('moves dates across months', () => {
    expect(addDays('2026-10-31', 1)).toBe('2026-11-01');
    expect(addDays('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('makes a plain "to" date include the whole Lagos day (R-10)', () => {
    expect(rangeEnd('2026-10-31').toISOString()).toBe(
      '2026-10-31T22:59:59.999Z',
    );
    expect(endOfBusinessDay('2026-10-31')).toEqual(rangeEnd('2026-10-31'));
    expect(rangeStart('2026-10-01').toISOString()).toBe(
      '2026-09-30T23:00:00.000Z',
    );
  });

  it('takes a full timestamp as it is', () => {
    expect(rangeEnd('2026-10-31T12:00:00Z').toISOString()).toBe(
      '2026-10-31T12:00:00.000Z',
    );
  });
});
