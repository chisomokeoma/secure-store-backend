import { Controller, Get, Inject } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { SkipThrottle } from '@nestjs/throttler';
import {
  HealthCheck,
  HealthCheckService,
  HealthIndicatorService,
  PrismaHealthIndicator,
} from '@nestjs/terminus';
import Redis from 'ioredis';
import { PrismaService } from '../prisma/prisma.service';
import { REDIS } from '../common/redis/redis.module';

/**
 * Health checks for the platform (OPS-07), outside rate limits.
 *
 * - `live`: the process is up; restart it if this fails.
 * - `ready`: it can serve requests, which needs the database. Point the
 *   load balancer here.
 * - `redis`: whether Redis answers, for monitoring. It isn't part of
 *   readiness: without Redis the API still serves (emails answer
 *   EMAIL_UNAVAILABLE, rate limits fall back to memory), and an outage
 *   shouldn't take every instance out of rotation.
 */
@ApiTags('Health')
@SkipThrottle()
@Controller('health')
export class HealthController {
  constructor(
    private readonly health: HealthCheckService,
    private readonly prismaCheck: PrismaHealthIndicator,
    private readonly indicators: HealthIndicatorService,
    private readonly prisma: PrismaService,
    @Inject(REDIS) private readonly redis: Redis,
  ) {}

  @Get('live')
  @ApiOperation({ summary: 'The process is up.' })
  live() {
    return { status: 'ok' };
  }

  @Get('ready')
  @HealthCheck()
  @ApiOperation({ summary: 'Ready to serve: the database answers.' })
  ready() {
    return this.health.check([
      () =>
        this.prismaCheck.pingCheck('database', this.prisma, { timeout: 3000 }),
    ]);
  }

  @Get('redis')
  @HealthCheck()
  @ApiOperation({
    summary:
      'Whether Redis answers. For monitoring only: the API serves without it.',
  })
  redisStatus() {
    return this.health.check([
      async () => {
        const redis = this.indicators.check('redis');
        try {
          await this.redis.ping();
          return redis.up();
        } catch (err) {
          return redis.down({ message: (err as Error).message });
        }
      },
    ]);
  }
}
