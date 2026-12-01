import { BadRequestException } from '@nestjs/common';
import { addDays, businessDate } from '../common/business-day';

/** How far back a deposit may be dated, in days (R-04). */
const DEFAULT_BACKDATE_DAYS = 30;

export function backdateDays(): number {
  const raw = process.env.DEPOSIT_BACKDATE_MAX_DAYS?.trim();
  const days = raw ? Number(raw) : NaN; // blank is unset, not 0
  return Number.isInteger(days) && days >= 0 ? days : DEFAULT_BACKDATE_DAYS;
}

/**
 * The deposit date to store for `raw`, refusing one after today or further
 * back than the allowed window (Lagos days). Storage is charged from this
 * date, so a future date would make storage free and an old one overcharge.
 */
export function depositDateFrom(raw: string): Date {
  const at = new Date(raw);
  const latest = businessDate();
  const earliest = addDays(latest, -backdateDays());
  const day = Number.isNaN(at.getTime()) ? '' : businessDate(at);
  if (!day || day > latest || day < earliest) {
    throw new BadRequestException({
      code: 'DEPOSIT_DATE_OUT_OF_RANGE',
      message: `The deposit date must be between ${earliest} and ${latest}.`,
      earliest,
      latest,
    });
  }
  return at;
}
