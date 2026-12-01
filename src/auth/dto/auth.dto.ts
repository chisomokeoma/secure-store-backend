import { Transform } from 'class-transformer';
import {
  IsEmail,
  IsNotEmpty,
  IsOptional,
  IsString,
  MinLength,
} from 'class-validator';

/** AUTH-02: sign-in emails are matched trimmed and lower-case. */
const NormalizeEmail = () =>
  Transform(({ value }) =>
    typeof value === 'string' ? value.trim().toLowerCase() : value,
  );

export class LoginDto {
  @NormalizeEmail()
  @IsEmail()
  email!: string;

  @IsString()
  @IsNotEmpty()
  password!: string;
}

export class ForgotPasswordDto {
  @NormalizeEmail()
  @IsEmail()
  email!: string;
}

export class ResetPasswordDto {
  @IsString()
  @IsNotEmpty()
  token!: string;

  // Strength is checked by the service (common/password-policy.ts), which
  // answers PASSWORD_TOO_WEAK.
  @IsString()
  @IsNotEmpty()
  newPassword!: string;
}

export class AuthResponseDto {
  success!: boolean;
  message!: string;
  accessToken?: string;
}

export class UserProfileDto {
  id!: string;
  email!: string;
  firstName!: string;
  lastName!: string;
  roles!: string[];
}

export class BaseResponseDto {
  success!: boolean;
  message!: string;
}

// ── Warehouse shared-credential auth ───────────────────────────────────────

export class WarehouseLoginDto {
  @NormalizeEmail()
  @IsEmail()
  email!: string;

  @IsString()
  @IsNotEmpty()
  password!: string;
}

export class WarehouseChangePasswordDto {
  @IsString()
  @IsNotEmpty()
  changeToken!: string;

  @IsString()
  @MinLength(8)
  newPassword!: string;
}

export class WarehouseSelectManagerDto {
  @IsString()
  @IsNotEmpty()
  selectToken!: string;

  @IsString()
  @IsNotEmpty()
  managerId!: string;

  /**
   * The chosen manager's own PIN, the one they set in Settings (AZ-05).
   * Missing or malformed PINs get a coded error from the service.
   */
  @IsOptional()
  @IsString()
  pin?: string;
}
