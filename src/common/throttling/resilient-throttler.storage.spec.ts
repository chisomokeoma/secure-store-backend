import { ResilientThrottlerStorage } from './resilient-throttler.storage';

describe('ResilientThrottlerStorage', () => {
  it('keeps counting in memory when Redis is unreachable', async () => {
    const storage = new ResilientThrottlerStorage('redis://127.0.0.1:1');
    try {
      const first = await storage.increment('k', 60_000, 2, 0, 'ip');
      const second = await storage.increment('k', 60_000, 2, 0, 'ip');
      const third = await storage.increment('k', 60_000, 2, 0, 'ip');
      expect([first.totalHits, second.totalHits, third.totalHits]).toEqual([
        1, 2, 3,
      ]);
      expect(third.isBlocked).toBe(true);
    } finally {
      storage.onApplicationShutdown();
    }
  });
});
