/**
 * Business days. SecureStore operates in Nigeria, so a "day" (a deposit
 * date, the end of a report range) is a day in Lagos time, whatever time
 * zone the server runs in.
 */
export const BUSINESS_TIME_ZONE = 'Africa/Lagos';

const YMD = new Intl.DateTimeFormat('en-CA', {
  timeZone: BUSINESS_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** The Lagos calendar date of `at`, as `YYYY-MM-DD`. */
export function businessDate(at: Date = new Date()): string {
  return YMD.format(at);
}

/** `ymd` (`YYYY-MM-DD`) moved by `days` calendar days. */
export function addDays(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * Lagos midnight at the start of `ymd`, as an instant. Lagos is UTC+1 all
 * year (no daylight saving), so this is 23:00 UTC the day before.
 */
export function startOfBusinessDay(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d) - 60 * 60 * 1000);
}

/** The last millisecond of `ymd` in Lagos time. */
export function endOfBusinessDay(ymd: string): Date {
  return new Date(startOfBusinessDay(addDays(ymd, 1)).getTime() - 1);
}

/** Whether `value` is a plain calendar date (`YYYY-MM-DD`), no time. */
export function isDateOnly(value: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/**
 * The start of a filter range. A plain date (`2026-10-01`) means the start
 * of that day in Lagos; a full timestamp is taken as it is.
 */
export function rangeStart(value: string): Date {
  return isDateOnly(value) ? startOfBusinessDay(value) : new Date(value);
}

/**
 * The end of a filter range, inclusive. A plain date (`2026-10-31`) means
 * the whole of that day in Lagos, so "1–31 October" includes the 31st
 * (R-10); a full timestamp is taken as it is.
 */
export function rangeEnd(value: string): Date {
  return isDateOnly(value) ? endOfBusinessDay(value) : new Date(value);
}
