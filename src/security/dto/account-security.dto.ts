import { IsOptional, IsString, MaxLength } from 'class-validator';

/*
 * Bodies of the account-security routes under /me (B-9). Fields are
 * optional strings: a missing one gets the service's own code
 * (PASSWORD_REQUIRED, PIN_FORMAT_INVALID, OTP_REQUIRED…), and anything that
 * isn't a string is refused before it reaches bcrypt.
 */

/** POST /me/transaction-pin */
export class SetPinDto {
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(20) pin?: string;
}

/** PATCH /me/transaction-pin */
export class ChangePinDto {
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(20) currentPin?: string;
  @IsOptional() @IsString() @MaxLength(20) newPin?: string;
}

/** DELETE /me/transaction-pin and POST /me/two-factor/enable */
export class PasswordConfirmDto {
  @IsOptional() @IsString() @MaxLength(200) password?: string;
}

/** POST /me/two-factor/disable */
export class DisableTwoFactorDto {
  @IsOptional() @IsString() @MaxLength(200) password?: string;
  @IsOptional() @IsString() @MaxLength(20) otp?: string;
}
