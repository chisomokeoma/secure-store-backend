import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { withTransition } from './inventory.tx';

/** A PrismaService stand-in whose $transaction runs `fn` once, in order. */
function fakePrisma(opts: { failFirstWith?: unknown } = {}) {
  const calls: string[] = [];
  let failed = false;
  const prisma = {
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => {
      calls.push('begin');
      if (opts.failFirstWith && !failed) {
        failed = true;
        throw opts.failFirstWith;
      }
      return fn({ tx: true });
    }),
  };
  return { prisma: prisma as any, calls };
}

describe('withTransition', () => {
  it('runs the work in the same transaction once the row moved', async () => {
    const { prisma } = fakePrisma();
    const work = jest.fn(async (tx: unknown) => ({ tx }));
    const result = await withTransition(
      prisma,
      async () => ({ count: 1 }),
      () => new ConflictException('moved already'),
      work,
    );
    expect(result).toEqual({ tx: { tx: true } });
    expect(work).toHaveBeenCalledTimes(1);
    expect(prisma.$transaction).toHaveBeenCalledWith(expect.any(Function), {
      isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
      timeout: 15_000,
      maxWait: 5_000,
    });
  });

  it('does no work and reports the conflict when the row had already moved', async () => {
    const { prisma } = fakePrisma();
    const work = jest.fn();
    await expect(
      withTransition(
        prisma,
        async () => ({ count: 0 }),
        () => new ConflictException({ code: 'PLEDGE_NOT_PENDING' }),
        work,
      ),
    ).rejects.toMatchObject({ response: { code: 'PLEDGE_NOT_PENDING' } });
    expect(work).not.toHaveBeenCalled();
  });

  it('retries when the pg adapter reports a write conflict (P2034)', async () => {
    const { prisma, calls } = fakePrisma({
      failFirstWith: new Prisma.PrismaClientKnownRequestError(
        'Transaction failed due to a write conflict or a deadlock. Please retry your transaction',
        { code: 'P2034', clientVersion: 'test' },
      ),
    });
    await expect(
      withTransition(
        prisma,
        async () => ({ count: 1 }),
        () => new Error('x'),
        async () => 'ok',
      ),
    ).resolves.toBe('ok');
    expect(calls).toEqual(['begin', 'begin']);
  });

  it('retries the whole transaction after a serialization failure', async () => {
    const { prisma, calls } = fakePrisma({
      failFirstWith: new Error('could not serialize access (40001)'),
    });
    const move = jest.fn(async () => ({ count: 1 }));
    await withTransition(
      prisma,
      move,
      () => new Error('x'),
      async () => 'ok',
    );
    expect(calls).toEqual(['begin', 'begin']);
    expect(move).toHaveBeenCalledTimes(1);
  });
});
