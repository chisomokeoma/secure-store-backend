import {
  ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { ThrottlerGuard, ThrottlerLimitDetail } from '@nestjs/throttler';
import type { Response } from 'express';

/**
 * ThrottlerGuard with the API's error shape: 429 with code `RATE_LIMITED`,
 * how long to wait in `retryAfterSeconds`, and a standard `Retry-After`
 * header.
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected throwThrottlingException(
    context: ExecutionContext,
    detail: ThrottlerLimitDetail,
  ): Promise<void> {
    const retryAfterSeconds = Math.max(
      1,
      detail.isBlocked ? detail.timeToBlockExpire : detail.timeToExpire,
    );
    context
      .switchToHttp()
      .getResponse<Response>()
      .setHeader('Retry-After', String(retryAfterSeconds));
    return Promise.reject(
      new HttpException(
        {
          code: 'RATE_LIMITED',
          message: 'Too many attempts. Please wait a moment and try again.',
          retryAfterSeconds,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      ),
    );
  }
}
