import { MeasurementUnit } from '@prisma/client';
import {
  IsDateString,
  IsEnum,
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsUUID,
  Max,
} from 'class-validator';

/** Currencies a reference price may be set in. Valuations add prices up, so
 * every price is in the one currency the platform settles in. */
export const PRICE_CURRENCIES = ['NGN'] as const;

/** PUT /admin/reference-prices (MT-01). */
export class SetReferencePriceDto {
  @IsUUID('all') commodityId!: string;

  // Stored as Decimal(20,2): positive, at most 2 decimals.
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @IsPositive()
  @Max(1e15)
  pricePerUnit!: number;

  /** Must be the commodity's own unit (PRICE_UNIT_MISMATCH otherwise). */
  @IsEnum(MeasurementUnit) unit!: MeasurementUnit;

  @IsOptional() @IsIn(PRICE_CURRENCIES) currency?: string;

  /** When the price takes effect; now if omitted. Not in the past. */
  @IsOptional() @IsDateString() effectiveFrom?: string;
}
