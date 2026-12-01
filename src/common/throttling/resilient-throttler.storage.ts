import { Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import { ThrottlerStorageRedisService } from '@nest-lab/throttler-storage-redis';
import Redis from 'ioredis';
import { redisOptions } from '../redis';

type StoredHits = Awaited<ReturnType<ThrottlerStorage['increment']>>;

/**
 * Rate-limit counters in Redis, so limits hold across API instances
 * (SEC-06). If Redis can't answer, the counters fall back to this
 * instance's memory instead of failing the request: a Redis outage then
 * loosens the limits to per-instance ones, but never takes the API down.
 */
export class ResilientThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly log = new Logger('Throttling');
  private readonly redis: Redis;
  private readonly shared: ThrottlerStorageRedisService;
  private readonly local = new ThrottlerStorageService();
  private degraded = false;

  constructor(url?: string) {
    // Fail fast rather than queue commands while disconnected.
    this.redis = new Redis({
      ...redisOptions(url),
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
      connectTimeout: 2_000,
      lazyConnect: false,
    });
    this.redis.on('error', () => undefined);
    this.shared = new ThrottlerStorageRedisService(this.redis);
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<StoredHits> {
    try {
      const record = await this.shared.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
      if (this.degraded) {
        this.degraded = false;
        this.log.log('Redis is back; rate limits are shared again.');
      }
      return record;
    } catch (err) {
      if (!this.degraded) {
        this.degraded = true;
        this.log.error(
          `Redis unavailable; rate limits fall back to this instance: ${(err as Error).message}`,
        );
      }
      return this.local.increment(
        key,
        ttl,
        limit,
        blockDuration,
        throttlerName,
      );
    }
  }

  onApplicationShutdown(): void {
    this.local.onApplicationShutdown();
    this.redis.disconnect(false);
  }
}
