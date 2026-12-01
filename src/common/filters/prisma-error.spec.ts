import { Prisma } from '@prisma/client';
import { mapPrismaError } from './prisma-error';

const known = (code: string, meta?: Record<string, unknown>) =>
  new Prisma.PrismaClientKnownRequestError(`boom ${code}`, {
    code,
    clientVersion: 'test',
    meta,
  });

describe('mapPrismaError', () => {
  it('maps a unique violation to 409 with the field (classic engine meta)', () => {
    expect(mapPrismaError(known('P2002', { target: ['clientCode'] }))).toEqual({
      status: 409,
      code: 'ALREADY_EXISTS',
      message: 'A record with this client code already exists.',
      field: 'clientCode',
    });
  });

  it('reads the field from the pg driver adapter meta', () => {
    const mapped = mapPrismaError(
      known('P2002', {
        driverAdapterError: { cause: { constraint: { fields: ['"name"'] } } },
      }),
    );
    expect(mapped).toMatchObject({ status: 409, field: 'name' });
  });

  it('names adapter columns the way the API does', () => {
    const mapped = mapPrismaError(
      known('P2002', {
        driverAdapterError: {
          cause: { constraint: { fields: ['"client_code"'] } },
        },
      }),
    );
    expect(mapped).toMatchObject({
      field: 'clientCode',
      message: 'A record with this client code already exists.',
    });
  });

  it('maps a missing record to 404', () => {
    expect(mapPrismaError(known('P2025'))).toMatchObject({
      status: 404,
      code: 'NOT_FOUND',
    });
  });

  it('maps a validation error to 400 without echoing the query', () => {
    const mapped = mapPrismaError(
      new Prisma.PrismaClientValidationError(
        'Invalid `prisma.withdrawal.findMany()` invocation: status "FOO"',
        { clientVersion: 'test' },
      ),
    );
    expect(mapped).toEqual({
      status: 400,
      code: 'INVALID_REQUEST',
      message: 'The request contains an invalid value.',
    });
  });

  it('leaves unknown errors alone', () => {
    expect(mapPrismaError(known('P1001'))).toBeNull();
    expect(mapPrismaError(new Error('x'))).toBeNull();
  });

  it('maps a busy pool or a transaction that cannot start to 503', () => {
    const busy = {
      status: 503,
      code: 'SERVICE_BUSY',
      retryAfterSeconds: 5,
    };
    expect(
      mapPrismaError(new Error('timeout exceeded when trying to connect')),
    ).toMatchObject(busy);
    expect(mapPrismaError(known('P2028'))).toMatchObject(busy);
  });
});
