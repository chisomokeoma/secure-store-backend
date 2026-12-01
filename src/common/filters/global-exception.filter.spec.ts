import { ArgumentsHost, BadRequestException, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { GlobalExceptionFilter } from './global-exception.filter';

function run(exception: unknown) {
  const res: any = {
    headersSent: false,
    statusCode: 0,
    body: undefined,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  const req = { requestId: 'req-123', method: 'GET', originalUrl: '/x' };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as unknown as ArgumentsHost;
  new GlobalExceptionFilter().catch(exception, host);
  return res;
}

describe('GlobalExceptionFilter', () => {
  const originalEnv = process.env.NODE_ENV;
  beforeAll(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });
  afterEach(() => {
    process.env.NODE_ENV = originalEnv;
  });

  it('hides internals of unexpected errors in production and returns the request id', () => {
    process.env.NODE_ENV = 'production';
    const res = run(new Error('relation "users" does not exist at pg://...'));
    expect(res.statusCode).toBe(500);
    expect(res.body).toEqual({
      technicalMessage: 'Something went wrong. Please try again.',
      message: 'Something went wrong. Please try again.',
      requestId: 'req-123',
      status: 500,
      state: 'error',
    });
    expect(Logger.prototype.error).toHaveBeenCalled();
  });

  it('hides internals unless NODE_ENV is development (R-12)', () => {
    const internal = new Error('relation "users" does not exist');
    for (const env of [undefined, 'prod', 'staging']) {
      if (env === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = env;
      expect(run(internal).body.technicalMessage).toBe(
        'Something went wrong. Please try again.',
      );
    }
    process.env.NODE_ENV = 'development';
    expect(run(internal).body.technicalMessage).toContain('relation');
  });

  it('passes structured fields from HttpExceptions through', () => {
    const res = run(
      new BadRequestException({
        code: 'OTP_INVALID',
        attemptsRemaining: 3,
        message: 'Incorrect OTP.',
      }),
    );
    expect(res.statusCode).toBe(400);
    expect(res.body).toMatchObject({
      message: 'Incorrect OTP.',
      code: 'OTP_INVALID',
      attemptsRemaining: 3,
      requestId: 'req-123',
      state: 'error',
    });
  });

  it('turns a unique violation into a 409 without the Prisma message', () => {
    const res = run(
      new Prisma.PrismaClientKnownRequestError(
        'Unique constraint failed on the fields: (`client_code`)',
        {
          code: 'P2002',
          clientVersion: 'test',
          meta: { target: ['clientCode'] },
        },
      ),
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.code).toBe('ALREADY_EXISTS');
    expect(JSON.stringify(res.body)).not.toContain('client_code');
  });

  it("answers the body parser's own 4xx with a code, not 500 (R-66)", () => {
    const tooLarge = Object.assign(new Error('request entity too large'), {
      status: 413,
      expose: true,
    });
    expect(run(tooLarge)).toMatchObject({
      statusCode: 413,
      body: { code: 'PAYLOAD_TOO_LARGE' },
    });
  });
});
