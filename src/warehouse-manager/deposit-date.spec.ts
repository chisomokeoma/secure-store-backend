import { BadRequestException } from '@nestjs/common';
import { backdateDays, depositDateFrom } from './deposit-date';

const DAY = 86_400_000;

describe('backdateDays', () => {
  const env = { ...process.env };
  afterEach(() => {
    process.env = { ...env };
  });

  it.each([
    [undefined, 30],
    ['', 30],
    ['  ', 30],
    ['soon', 30],
    ['-1', 30],
    ['2.5', 30],
    ['0', 0],
    ['7', 7],
  ])('DEPOSIT_BACKDATE_MAX_DAYS=%p allows %p days', (raw, days) => {
    if (raw === undefined) delete process.env.DEPOSIT_BACKDATE_MAX_DAYS;
    else process.env.DEPOSIT_BACKDATE_MAX_DAYS = raw;
    expect(backdateDays()).toBe(days);
  });
});

describe('depositDateFrom', () => {
  const env = { ...process.env };
  beforeEach(() => {
    delete process.env.DEPOSIT_BACKDATE_MAX_DAYS;
  });
  afterEach(() => {
    process.env = { ...env };
  });

  function refusal(raw: string) {
    try {
      depositDateFrom(raw);
    } catch (err) {
      expect(err).toBeInstanceOf(BadRequestException);
      return (err as BadRequestException).getResponse() as Record<
        string,
        unknown
      >;
    }
    throw new Error(`${raw} was accepted`);
  }

  it('accepts today and a date inside the window', () => {
    const now = new Date();
    expect(depositDateFrom(now.toISOString())).toEqual(now);
    const earlier = new Date(Date.now() - 10 * DAY);
    expect(depositDateFrom(earlier.toISOString())).toEqual(earlier);
  });

  it.each([
    ['a later day', new Date(Date.now() + 2 * DAY).toISOString()],
    ['a day before the window', new Date(Date.now() - 32 * DAY).toISOString()],
    ['something that is not a date', 'soon'],
  ])('refuses %s with the window', (_case, raw) => {
    const body = refusal(raw);
    expect(body.code).toBe('DEPOSIT_DATE_OUT_OF_RANGE');
    expect(body.earliest).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(body.latest).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
