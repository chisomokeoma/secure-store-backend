import {
  IsDateString,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
} from 'class-validator';
import { ApiPropertyOptional } from '@nestjs/swagger';

class WithdrawalAmountDto {
  @IsString()
  receiptId!: string;

  // Receipts are stored to 3 decimal places (INT-03); whole numbers for
  // BAG and UNIT commodities are checked in the service.
  @IsNumber(
    { allowNaN: false, allowInfinity: false, maxDecimalPlaces: 3 },
    { message: 'quantity must be a number with at most 3 decimal places' },
  )
  @IsPositive()
  quantity!: number;
}

export class CalculateWithdrawalDto extends WithdrawalAmountDto {
  /**
   * The planned collection date (`YYYY-MM-DD`). With it, the quote covers
   * storage through that day, which is what the withdrawal will charge
   * (FEE-03); without it, storage to now.
   */
  @IsOptional()
  @IsDateString()
  plannedDate?: string;
}

export class CreateWithdrawalDto extends WithdrawalAmountDto {
  @IsOptional()
  @IsString()
  reason?: string;

  /** `YYYY-MM-DD`, today or later. The fee covers storage through it. */
  @IsDateString()
  plannedDate!: string;

  // 2FA fields — required only when the acting client has 2FA enabled.
  // `pin` is the client's 4-digit transaction PIN (skipped on WM-on-behalf
  // because the WM doesn't have it). `otp` is the 6-digit code delivered
  // to the client via email (POST /me/transactions/request-otp client side,
  // POST /manager/clients/:id/transactions/request-otp on-behalf side).
  @IsOptional()
  @IsString()
  pin?: string;

  @IsOptional()
  @IsString()
  otp?: string;
}

export class WithdrawalCalculationResponseDto {
  totalFee!: number;
  breakdown!: any;
}

export class WithdrawalListItemDto {
  id!: string;
  reference!: string;
  receiptNumber!: string;
  commodity!: string;
  quantity!: number;
  status!: string;
  createdAt!: Date;
}

export class PaginationMetaDto {
  total!: number;
  page!: number;
  limit!: number;
  totalPages!: number;
}

export class PaginatedWithdrawalResponseDto {
  data!: WithdrawalListItemDto[];
  meta!: PaginationMetaDto;
}

export class WithdrawalResponseDto {
  id!: string;
  status!: string;
  quantity!: number;
  reference?: string;
  fee?: number;
  reason?: string;
  plannedDate?: Date;
}

/**
 * Patch payload for editing a previously-filed withdrawal. Every field is
 * optional — omit a field to leave the existing value untouched.
 *
 * Authorisation + state restrictions live in the service:
 *   • WM/owner edit  → only while the withdrawal is PENDING_PAYMENT
 *   • TA edit        → any state EXCEPT terminal (COMPLETED, REJECTED).
 *                      In APPROVED state the editable surface shrinks
 *                      further (no `reason` rewrites once the admin has
 *                      committed) — see the service for the exact rules.
 *
 * `quantity` is intentionally NOT editable here — changing it would require
 * releasing the existing held receipt and re-holding a different child,
 * which is a different flow. If the quantity is wrong, reject the
 * withdrawal and refile it.
 */
export class EditWithdrawalDto {
  @IsOptional() @IsString() reason?: string;
  @IsOptional() @IsDateString() plannedDate?: string;
  // Free-text audit reason — recorded on the ActivityLog row so the trail
  // captures WHY the edit happened.
  @IsOptional() @IsString() editReason?: string;
}

/** POST /withdrawals/:id/cancel (FLOW-03). */
export class CancelWithdrawalDto {
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/**
 * POST /withdrawals/:id/reject and POST /admin/withdrawals/:id/reject: the
 * reason is kept and told to the client.
 */
export class RejectWithdrawalDto {
  @ApiPropertyOptional({ maxLength: 500 })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
