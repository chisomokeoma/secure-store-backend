import { BadRequestException } from '@nestjs/common';

/**
 * One rule for every new password: at least 8 characters, with an upper-case
 * letter, a lower-case letter and a digit. Applies to a password set through
 * a link, a changed password and the desk's password.
 */
const STRONG = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d).{8,}$/;

export const PASSWORD_RULE =
  'Password must be at least 8 characters with at least one uppercase letter, one lowercase letter, and one digit.';

export function isStrongPassword(password: string): boolean {
  return STRONG.test(password);
}

/** 400 `PASSWORD_TOO_WEAK` unless `password` meets the rule. */
export function assertStrongPassword(password: string): void {
  if (!isStrongPassword(password)) {
    throw new BadRequestException({
      code: 'PASSWORD_TOO_WEAK',
      message: PASSWORD_RULE,
    });
  }
}
