import { ExecutionContext } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { routeSetsLimit } from './throttling.module';

class Routes {
  @Throttle({ account: { limit: 3, ttl: 1000 } })
  limited() {}

  open() {}
}

const contextFor = (method: 'limited' | 'open') =>
  ({
    getHandler: () => Routes.prototype[method],
    getClass: () => Routes,
  }) as unknown as ExecutionContext;

describe('routeSetsLimit', () => {
  it('sees a limit @Throttle sets, and none on other routes', () => {
    expect(routeSetsLimit(contextFor('limited'), 'account')).toBe(true);
    expect(routeSetsLimit(contextFor('open'), 'account')).toBe(false);
    expect(routeSetsLimit(contextFor('limited'), 'ip')).toBe(false);
  });
});
