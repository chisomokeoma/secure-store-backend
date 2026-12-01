import { Type } from 'class-transformer';
import {
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/** A bank account clients pay withdrawal fees into (FEAT-02). */
export class PaymentDestinationDto {
  @IsString() @IsNotEmpty() @MaxLength(100) bankName!: string;

  @Matches(/^\d{10}$/, {
    message: 'accountNumber must be a 10-digit account number (NUBAN)',
  })
  accountNumber!: string;

  @IsString() @IsNotEmpty() @MaxLength(100) accountName!: string;

  /** Shown with the account, e.g. "Use your withdrawal reference". */
  @IsOptional() @IsString() @MaxLength(500) instructions?: string;
}

/**
 * PUT /admin/payment-settings. Leave a field out to keep it; `destination:
 * null` removes the tenant's account.
 */
export class UpdatePaymentSettingsDto {
  /** Added to every withdrawal's storage fee (DATA-01). */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @Min(0)
  @Max(1e9)
  handlingFee?: number;

  @IsOptional()
  @ValidateNested()
  @Type(() => PaymentDestinationDto)
  destination?: PaymentDestinationDto | null;
}
