import {
  IsIn,
  IsNumber,
  IsOptional,
  IsPositive,
  IsUUID,
} from 'class-validator';
import type { TransactionOtpPurpose } from '@prisma/client';

/** POST /me/transactions/request-otp: a code for the caller's own action. */
export class RequestOwnOtpDto {
  @IsIn(['WITHDRAWAL', 'LOAN', 'TRADE', 'DISABLE_2FA', 'CHANGE_PASSWORD'])
  purpose!: TransactionOtpPurpose;

  /** The receipt the action is on. The code then works for it only. */
  @IsOptional()
  @IsUUID()
  resourceId?: string;
}

/**
 * POST /manager/clients/:id/transactions/request-otp: the depositor's code
 * for an action a manager takes for them. It is tied to the receipt and to
 * the terms (AZ-08): the quantity of a withdrawal, the price of a listing,
 * the amount of a loan. The email tells the depositor all of it.
 */
export class RequestDepositorOtpDto {
  @IsIn(['WITHDRAWAL', 'LOAN', 'TRADE'])
  purpose!: TransactionOtpPurpose;

  /** The receipt the manager is acting on. */
  @IsUUID()
  resourceId!: string;

  /** WITHDRAWAL: the quantity to withdraw. Required for it. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 3 })
  @IsPositive()
  quantity?: number;

  /** TRADE: the price per unit to list at. Required for it. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @IsPositive()
  pricePerUnit?: number;

  /** LOAN: the amount to borrow. Required for it. */
  @IsOptional()
  @IsNumber({ allowNaN: false, allowInfinity: false, maxDecimalPlaces: 2 })
  @IsPositive()
  amount?: number;
}
