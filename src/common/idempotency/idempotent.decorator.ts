import { applyDecorators, UseInterceptors } from '@nestjs/common';
import { ApiHeader } from '@nestjs/swagger';
import { IdempotencyInterceptor } from './idempotency.interceptor';

/** Marks a create as safe to retry with an `Idempotency-Key` header (S-8). */
export function Idempotent() {
  return applyDecorators(
    UseInterceptors(IdempotencyInterceptor),
    ApiHeader({
      name: 'Idempotency-Key',
      required: false,
      description:
        'A fresh value per submission (e.g. a UUID). A retry with the same key gets the first answer again instead of creating a second record.',
    }),
  );
}
