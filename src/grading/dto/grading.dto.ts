import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { GradingLogic, MeasurementUnit } from '@prisma/client';
import {
  ArrayMaxSize,
  ArrayUnique,
  IsArray,
  IsBoolean,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { IsNumberRecord } from '../../common/validators/is-number-record';

const MAX_GRADES = 10;

export class CreateCommodityDto {
  @ApiProperty({ example: 'Maize' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @ApiPropertyOptional({ example: 'MAIZE-001' })
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  code?: string;

  @ApiProperty({ enum: MeasurementUnit })
  @IsEnum(MeasurementUnit)
  unitOfMeasure!: MeasurementUnit;

  @ApiPropertyOptional({ enum: GradingLogic, default: GradingLogic.PERCENTAGE })
  @IsOptional()
  @IsEnum(GradingLogic)
  gradingLogic?: GradingLogic;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_GRADES, default: 3 })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_GRADES)
  numberOfGrades?: number;

  @ApiPropertyOptional({ example: 50 })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.001)
  standardBagWeightKg?: number;

  @ApiPropertyOptional({
    example: 0.92,
    description: 'Kilograms per litre, for LITRE commodities.',
  })
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.001)
  standardDensityKgPerLitre?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class UpdateCommodityDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  code?: string;

  @ApiPropertyOptional({ enum: MeasurementUnit })
  @IsOptional()
  @IsEnum(MeasurementUnit)
  unitOfMeasure?: MeasurementUnit;

  @ApiPropertyOptional({ enum: GradingLogic })
  @IsOptional()
  @IsEnum(GradingLogic)
  gradingLogic?: GradingLogic;

  @ApiPropertyOptional({ minimum: 1, maximum: MAX_GRADES })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_GRADES)
  numberOfGrades?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.001)
  standardBagWeightKg?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false })
  @Min(0.001)
  standardDensityKgPerLitre?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  description?: string;
}

export class CreateGradingParameterDto {
  @ApiProperty({ example: 'Foreign Matter' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name!: string;

  @ApiProperty({ example: '%' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  unit!: string;

  @ApiProperty()
  @IsBoolean()
  isDefective!: boolean;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'number' },
    example: { 'Grade 1': 0.5, 'Grade 2': 1.0, 'Grade 3': 1.5 },
  })
  @IsNumberRecord({ maxKeys: MAX_GRADES })
  thresholds!: Record<string, number>;
}

export class UpdateGradingParameterDto {
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(80)
  name?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(20)
  unit?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsBoolean()
  isDefective?: boolean;

  @ApiPropertyOptional({
    type: 'object',
    additionalProperties: { type: 'number' },
  })
  @IsOptional()
  @IsNumberRecord({ maxKeys: MAX_GRADES })
  thresholds?: Record<string, number>;
}

export class ApplyToWarehousesDto {
  @ApiProperty()
  @IsUUID('all')
  commodityId!: string;

  @ApiPropertyOptional({
    type: [String],
    description: 'Omit to apply to every warehouse in the organisation.',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  warehouseIds?: string[];
}

export class ScorePreviewDto {
  @ApiProperty()
  @IsUUID('all')
  commodityId!: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: { type: 'number' },
    example: { 'Foreign Matter': 0.3, Moisture: 12.5 },
  })
  @IsNumberRecord({ maxKeys: 50 })
  measurements!: Record<string, number>;
}
