import { Controller, Get } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { BUSINESS_TIME_ZONE } from '../common/business-day';
import { PASSWORD_RULE } from '../common/password-policy';
import { SESSION_LIMITS } from '../auth/token-config';
import { listingTtlDays } from '../trades/trades.service';
import { backdateDays } from '../warehouse-manager/deposit-date';
import { PENDING_PAYMENT_TTL_MINUTES } from '../withdrawals/withdrawals.service';
import {
  OTP_TTL_MINUTES,
  PIN_MAX_ATTEMPTS,
} from '../security/security.service';
import { STORAGE_KIND_CONFIG } from '../storage/storage.types';
import { currentTermsVersion } from '../users/users.service';

/**
 * The rules the backend owns, for the FE to read instead of copying them
 * (R-51): what a form allows, how long things last. Nothing here is secret,
 * so no sign-in is needed (the sign-in pages use the password rule).
 */
@ApiTags('Config')
@Controller('config')
export class PublicConfigController {
  @Get('public')
  @ApiOperation({
    summary:
      "The backend's rules the FE shows or checks: currency, time zone, listing and payment windows, code and session lengths, the password rule, upload limits.",
  })
  get() {
    return {
      currency: 'NGN',
      timeZone: BUSINESS_TIME_ZONE,
      tradeListingDays: listingTtlDays(),
      depositBackdateDays: backdateDays(),
      withdrawalPaymentWindowMinutes: PENDING_PAYMENT_TTL_MINUTES,
      oneTimeCodeMinutes: OTP_TTL_MINUTES,
      pinAttemptsBeforeLock: PIN_MAX_ATTEMPTS,
      password: { minLength: 8, rule: PASSWORD_RULE },
      // The privacy notice and terms people must accept; null until set.
      termsVersion: currentTermsVersion(),
      sessions: {
        personalHours: SESSION_LIMITS.personalSeconds / 3600,
        deskHours: SESSION_LIMITS.deskSeconds / 3600,
        staffIdleMinutes: SESSION_LIMITS.staffIdleSeconds / 60,
        clientIdleMinutes: SESSION_LIMITS.clientIdleSeconds / 60,
      },
      uploads: Object.fromEntries(
        Object.entries(STORAGE_KIND_CONFIG).map(([kind, c]) => [
          kind,
          { maxBytes: c.maxBytes, allowedMimeTypes: c.allowedMimeTypes },
        ]),
      ),
    };
  }
}
