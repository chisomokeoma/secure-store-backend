import {
  CallHandler,
  ConflictException,
  ExecutionContext,
  Inject,
  Injectable,
  Logger,
  NestInterceptor,
  UnprocessableEntityException,
  BadRequestException,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import Redis from 'ioredis';
import {
  Observable,
  from,
  of,
  switchMap,
  tap,
  catchError,
  throwError,
} from 'rxjs';
import { REDIS } from '../redis/redis.module';

/** How long a key is remembered. */
const TTL_SECONDS = 24 * 60 * 60;
/** While the first request with a key is still running. */
const PENDING_TTL_SECONDS = 60;
const KEY_SHAPE = /^[A-Za-z0-9_\-:.]{8,128}$/;

interface Stored {
  state: 'pending' | 'done';
  fingerprint: string;
  body?: unknown;
}

/**
 * Safe retries for creates (S-8), following the `Idempotency-Key` header
 * convention. When a request carries the header:
 *
 * - the first one runs, and its answer is kept for 24 hours;
 * - a retry with the same key and body gets that answer again, marked
 *   `Idempotency-Replayed: true`, and nothing is created twice;
 * - the same key with a different body is refused (422
 *   `IDEMPOTENCY_KEY_REUSED`), and one arriving while the first is still
 *   running is told to wait (409 `IDEMPOTENCY_IN_PROGRESS`).
 *
 * Keys are per user and route. A request that fails isn't kept, so it can be
 * retried. Without Redis the request simply runs.
 */
@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly log = new Logger('Idempotency');

  constructor(@Inject(REDIS) private readonly redis: Redis) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const http = context.switchToHttp();
    const req = http.getRequest<Request & { user?: { id?: string } }>();
    const res = http.getResponse<Response>();
    const header = req.headers['idempotency-key'];
    if (typeof header !== 'string' || !header) return next.handle();
    if (!KEY_SHAPE.test(header)) {
      throw new BadRequestException({
        code: 'IDEMPOTENCY_KEY_INVALID',
        message:
          'Idempotency-Key must be 8 to 128 letters, digits, dashes, underscores, dots or colons.',
      });
    }
    const routePath = (req.route as { path?: string } | undefined)?.path;
    const route = `${req.method} ${req.baseUrl}${routePath ?? req.path}`;
    const storeKey = `idem:${req.user?.id ?? 'anon'}:${route}:${header}`;
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(req.body ?? {}))
      .digest('hex');

    return from(this.claim(storeKey, fingerprint)).pipe(
      switchMap((claim) => {
        if (claim === 'unavailable') return next.handle();
        if (claim !== 'claimed') {
          if (claim.fingerprint !== fingerprint) {
            throw new UnprocessableEntityException({
              code: 'IDEMPOTENCY_KEY_REUSED',
              message:
                'This Idempotency-Key was used for a different request. Use a new key.',
            });
          }
          if (claim.state === 'pending') {
            throw new ConflictException({
              code: 'IDEMPOTENCY_IN_PROGRESS',
              message:
                'The same request is still being processed. Try again in a moment.',
              retryAfterSeconds: 2,
            });
          }
          res.setHeader('Idempotency-Replayed', 'true');
          return of(claim.body);
        }
        return next.handle().pipe(
          tap((body) => void this.remember(storeKey, fingerprint, body)),
          catchError((err: unknown) => {
            void this.redis.del(storeKey).catch(() => undefined);
            return throwError(() => err);
          }),
        );
      }),
    );
  }

  /** Claims the key, or returns what's stored under it. */
  private async claim(
    key: string,
    fingerprint: string,
  ): Promise<'claimed' | 'unavailable' | Stored> {
    try {
      const pending: Stored = { state: 'pending', fingerprint };
      const set = await this.redis.set(
        key,
        JSON.stringify(pending),
        'EX',
        PENDING_TTL_SECONDS,
        'NX',
      );
      if (set === 'OK') return 'claimed';
      const raw = await this.redis.get(key);
      return raw ? (JSON.parse(raw) as Stored) : 'claimed';
    } catch (err) {
      this.log.warn(
        `Idempotency unavailable, request runs without it: ${(err as Error).message}`,
      );
      return 'unavailable';
    }
  }

  private async remember(key: string, fingerprint: string, body: unknown) {
    const done: Stored = { state: 'done', fingerprint, body };
    await this.redis
      .set(key, JSON.stringify(done), 'EX', TTL_SECONDS)
      .catch((err: Error) =>
        this.log.warn(`Idempotency answer not stored: ${err.message}`),
      );
  }
}
