import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { BillingFrequency, FeeType } from '@prisma/client';
import {
  IsEnum,
  IsInt,
  IsNumber,
  IsOptional,
  IsUUID,
  Matches,
  Max,
  Min,
} from 'class-validator';

const MAX_RATE = 1_000_000_000;

export class CreateStorageFeePolicyDto {
  @ApiProperty({ enum: FeeType })
  @IsEnum(FeeType)
  feeType!: FeeType;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Omit for every warehouse in the organisation.',
  })
  @IsOptional()
  @IsUUID('all')
  warehouseId?: string | null;

  @ApiPropertyOptional({
    nullable: true,
    description: 'Omit for every commodity.',
  })
  @IsOptional()
  @IsUUID('all')
  commodityId?: string | null;

  @ApiProperty({ example: 500 })
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_RATE)
  rate!: number;

  @ApiProperty({ enum: BillingFrequency })
  @IsEnum(BillingFrequency)
  billingFrequency!: BillingFrequency;

  @ApiPropertyOptional({ example: 7, default: 0 })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  gracePeriodDays?: number;

  @ApiPropertyOptional({ example: 5, default: 0 })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  latePenaltyPct?: number;

  @ApiPropertyOptional({ example: 'NGN', default: 'NGN' })
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a 3-letter ISO code' })
  currency?: string;
}

export class UpdateStorageFeePolicyDto {
  @ApiPropertyOptional({ enum: FeeType })
  @IsOptional()
  @IsEnum(FeeType)
  feeType?: FeeType;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID('all')
  warehouseId?: string | null;

  @ApiPropertyOptional({ nullable: true })
  @IsOptional()
  @IsUUID('all')
  commodityId?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(MAX_RATE)
  rate?: number;

  @ApiPropertyOptional({ enum: BillingFrequency })
  @IsOptional()
  @IsEnum(BillingFrequency)
  billingFrequency?: BillingFrequency;

  @ApiPropertyOptional({ nullable: true, description: 'null means none (0).' })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  gracePeriodDays?: number | null;

  @ApiPropertyOptional({ nullable: true, description: 'null means none (0).' })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0)
  @Max(100)
  latePenaltyPct?: number | null;

  @ApiPropertyOptional()
  @IsOptional()
  @Matches(/^[A-Z]{3}$/, { message: 'currency must be a 3-letter ISO code' })
  currency?: string;
}
