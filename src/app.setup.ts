import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  INestApplication,
  ValidationError,
  ValidationPipe,
} from '@nestjs/common';
import type { Application, NextFunction, Request, Response } from 'express';
import helmet from 'helmet';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Request pipeline shared by main.ts and the end-to-end tests, so the tests
 * exercise exactly what production runs.
 */
export function configureApp(app: INestApplication): void {
  // Which proxies to believe about the client's address: rate limits count
  // per address (trustProxySetting).
  (app.getHttpAdapter().getInstance() as Application).set(
    'trust proxy',
    trustProxySetting(process.env.TRUST_PROXY),
  );

  // Standard security headers (INF-02). The API answers JSON and files,
  // never pages, so the defaults suit it. Cross-origin reads are governed by
  // CORS below, so the resource policy that would block the FE's own origin
  // is off.
  app.use(helmet({ crossOriginResourcePolicy: false }));

  // Every request gets an id, echoed in the X-Request-Id header and in error
  // bodies, so a user-reported failure can be found in the logs. A caller-
  // supplied id is kept only if it is short and plain.
  app.use((req: Request, res: Response, next: NextFunction) => {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && REQUEST_ID_PATTERN.test(incoming)
        ? incoming
        : randomUUID();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);
    next();
  });

  app.enableCors({
    origin: process.env.CORS_ORIGINS?.split(',').map((o) => o.trim()) ?? [
      'http://localhost:3000',
      'http://localhost:3003',
      'http://localhost:5173',
    ],
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    credentials: true,
    allowedHeaders: [
      'Content-Type',
      'Authorization',
      'X-Active-Role',
      'Idempotency-Key',
    ],
    exposedHeaders: ['X-Request-Id', 'Retry-After', 'Idempotency-Replayed'],
    // Browsers may reuse a preflight answer this long (Chrome caps it at
    // 2 hours), instead of repeating it before most calls (R-15).
    maxAge: 7200,
  });

  app.setGlobalPrefix('store/v1');

  // DTO validation. `whitelist` strips undeclared fields; request bodies are
  // always DTO classes (enforced by src/common/request-bodies.spec.ts), so
  // nothing unvalidated reaches a service.
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      // One message for people, and `errors` per field so a form can mark
      // the inputs (R-59).
      exceptionFactory: (errors) => validationFailed(errors),
    }),
  );

  app.useGlobalInterceptors(new ResponseInterceptor());
  app.useGlobalFilters(new GlobalExceptionFilter());
}

/**
 * Proxies trusted when TRUST_PROXY is unset: those on this machine or on a
 * private network, as Rails trusts by default. A host's load balancer
 * reaches the API from a private address, so each caller is counted on its
 * own; a caller on the internet can't forge X-Forwarded-For, because its
 * own address isn't trusted.
 */
export const DEFAULT_TRUSTED_PROXIES = ['loopback', 'linklocal', 'uniquelocal'];

/**
 * TRUST_PROXY as Express's `trust proxy` value: `false` trusts no proxy;
 * `true`, a hop count such as `1`, or addresses and subnets, comma-separated.
 */
export function trustProxySetting(
  raw: string | undefined,
): boolean | number | string[] {
  const value = raw?.trim();
  if (!value) return DEFAULT_TRUSTED_PROXIES;
  if (value === 'false') return false;
  if (value === 'true') return true;
  if (/^\d+$/.test(value)) return Number(value);
  return value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
}

/**
 * 400 `VALIDATION_FAILED`: `message` joins every problem, as before, and
 * `errors` lists them by field, with nested fields as paths
 * (`personalInfo.contactEmail`, `directors.0.nin`).
 */
export function validationFailed(errors: ValidationError[]) {
  const byField: { field: string; messages: string[] }[] = [];
  const walk = (list: ValidationError[], prefix: string) => {
    for (const e of list) {
      const field = prefix ? `${prefix}.${e.property}` : e.property;
      const messages = Object.values(e.constraints ?? {});
      if (messages.length) byField.push({ field, messages });
      if (e.children?.length) walk(e.children, field);
    }
  };
  walk(errors, '');
  return new BadRequestException({
    code: 'VALIDATION_FAILED',
    message: `Validation failed: ${byField.flatMap((e) => e.messages).join('. ')}`,
    errors: byField,
  });
}
