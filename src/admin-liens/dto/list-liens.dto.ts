import { Type } from 'class-transformer';
import {
  IsEnum,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { LienStatus } from '@prisma/client';

/**
 * GET /admin/liens (SCOPE-03). `search` matches a receipt number (the
 * liened lot or the pledged receipt), the client's name, the bank's name,
 * or a lien id; every word must match something.
 */
export class ListAdminLiensDto {
  @IsOptional() @IsString() @MaxLength(100) search?: string;

  @IsOptional() @IsEnum(LienStatus) status?: LienStatus;

  @IsOptional() @IsUUID('all') financierOrgId?: string;

  @IsOptional() @IsUUID('all') tenantId?: string;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) page?: number;

  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
