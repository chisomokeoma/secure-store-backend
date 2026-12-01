import { HttpStatus } from '@nestjs/common';
import { Prisma } from '@prisma/client';

export interface MappedPrismaError {
  status: number;
  code: string;
  message: string;
  field?: string;
  /** For 503s: when to try again, sent as Retry-After too. */
  retryAfterSeconds?: number;
}

const SERVICE_BUSY: MappedPrismaError = {
  status: HttpStatus.SERVICE_UNAVAILABLE,
  code: 'SERVICE_BUSY',
  message: 'The service is busy. Please try again in a moment.',
  retryAfterSeconds: 5,
};

/**
 * Turns the database errors a client can cause into proper HTTP answers.
 * The raw Prisma message (which names tables, columns and query parts) is
 * never included; callers log it server-side instead. Returns null for
 * anything that is not a known, client-caused database error.
 */
export function mapPrismaError(err: unknown): MappedPrismaError | null {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    switch (err.code) {
      case 'P2002': {
        const field = uniqueConstraintField(err.meta);
        return {
          status: HttpStatus.CONFLICT,
          code: 'ALREADY_EXISTS',
          message: field
            ? `A record with this ${humanise(field)} already exists.`
            : 'A record with the same details already exists.',
          ...(field ? { field } : {}),
        };
      }
      case 'P2025':
        return {
          status: HttpStatus.NOT_FOUND,
          code: 'NOT_FOUND',
          message: 'The record was not found.',
        };
      case 'P2003':
        return {
          status: HttpStatus.CONFLICT,
          code: 'RELATED_RECORD_CONFLICT',
          message:
            'This change conflicts with a related record that does not exist or is still in use.',
        };
      case 'P2000':
        return {
          status: HttpStatus.BAD_REQUEST,
          code: 'VALUE_TOO_LONG',
          message: 'One of the values is too long.',
        };
      case 'P2034':
        return {
          status: HttpStatus.CONFLICT,
          code: 'CONCURRENT_UPDATE',
          message:
            'Another change to the same record happened at the same time. Please try again.',
        };
      // A transaction that couldn't start in time: the database is busy.
      case 'P2024':
      case 'P2028':
        return SERVICE_BUSY;
      default:
        return null;
    }
  }
  // No connection free within DB_POOL_CONNECT_TIMEOUT_MS (B-16). pg-pool
  // raises a plain Error, for queries and transactions alike.
  if (
    err instanceof Error &&
    err.message === 'timeout exceeded when trying to connect'
  ) {
    return SERVICE_BUSY;
  }
  if (err instanceof Prisma.PrismaClientValidationError) {
    // Almost always an unvalidated value reaching a query (e.g. an unknown
    // enum in a query string).
    return {
      status: HttpStatus.BAD_REQUEST,
      code: 'INVALID_REQUEST',
      message: 'The request contains an invalid value.',
    };
  }
  return null;
}

/**
 * The first field of the violated unique constraint, named as the API names
 * it so a form can highlight the input. The classic engine puts the field in
 * `meta.target`; the pg driver adapter nests the database column (e.g.
 * `"client_code"`) under `meta.driverAdapterError.cause.constraint.fields`,
 * which is converted back to the camelCase field (`clientCode`).
 */
function uniqueConstraintField(meta: unknown): string | undefined {
  const m = meta as Record<string, any> | undefined;
  const target = m?.target;
  if (Array.isArray(target) && typeof target[0] === 'string') return target[0];
  const fields = m?.driverAdapterError?.cause?.constraint?.fields;
  if (Array.isArray(fields) && typeof fields[0] === 'string') {
    return fields[0]
      .replace(/^"|"$/g, '')
      .replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
  }
  return undefined;
}

function humanise(field: string): string {
  return field
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
}
