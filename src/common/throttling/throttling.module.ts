import { ExecutionContext, Logger, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule } from '@nestjs/throttler';
import { AppThrottlerGuard } from './app-throttler.guard';
import { ResilientThrottlerStorage } from './resilient-throttler.storage';

const MINUTE = 60_000;

/**
 * Throttling can be switched off for local test runs (THROTTLE_ENABLED=
 * false), never in production.
 */
function throttlingEnabled(): boolean {
  if (process.env.THROTTLE_ENABLED !== 'false') return true;
  if (process.env.NODE_ENV === 'production') {
    new Logger('Throttling').warn(
      'THROTTLE_ENABLED=false is ignored in production.',
    );
    return true;
  }
  return false;
}

/**
 * Whether a route sets its own limit for the named throttler with
 * `@Throttle({ [name]: ... })`. Reads the metadata key @nestjs/throttler
 * writes (not exported by the package; throttling.module.spec.ts pins it).
 */
export function routeSetsLimit(context: ExecutionContext, name: string) {
  const key = `THROTTLER:LIMIT${name}`;
  return (
    Reflect.getMetadata(key, context.getHandler()) !== undefined ||
    Reflect.getMetadata(key, context.getClass()) !== undefined
  );
}

function perMinute(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isInteger(value) && value > 0 ? value : fallback;
}

/**
 * Rate limiting for every route (SEC-06), with counters in Redis.
 *
 * - `ip`: a flood limit per client address on every route.
 * - `account`: unlimited unless a route sets it (see limits.ts), per
 *   account or signed-in user.
 *
 * Behind a proxy, set TRUST_PROXY so the client address is the caller's,
 * not the proxy's (app.setup.ts).
 */
@Module({
  imports: [
    ThrottlerModule.forRootAsync({
      useFactory: () => {
        const enabled = throttlingEnabled();
        return {
          throttlers: [
            {
              name: 'ip',
              ttl: MINUTE,
              limit: perMinute('THROTTLE_IP_PER_MINUTE', 600),
            },
            {
              name: 'account',
              ttl: MINUTE,
              limit: Number.MAX_SAFE_INTEGER,
              // Counted only where a route sets it. A throttler's own
              // skipIf replaces the module's, so it repeats the off switch.
              skipIf: (context) =>
                !enabled || !routeSetsLimit(context, 'account'),
            },
          ],
          storage: new ResilientThrottlerStorage(),
          skipIf: () => !enabled,
        };
      },
    }),
  ],
  providers: [{ provide: APP_GUARD, useClass: AppThrottlerGuard }],
})
export class ThrottlingModule {}
