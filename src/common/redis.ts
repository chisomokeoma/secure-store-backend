import type { RedisOptions } from 'ioredis';

/**
 * Connection options for REDIS_URL, shared by the email queue and the rate
 * limiter. Accepts `redis://` and `rediss://` (TLS, as managed Redis
 * services require), credentials in the URL, and a database number in the
 * path, e.g. `rediss://default:secret@host:6380/0`.
 */
export function redisOptions(
  raw: string = process.env.REDIS_URL ?? 'redis://localhost:6379',
): RedisOptions {
  const u = new URL(raw);
  const db = u.pathname.length > 1 ? Number(u.pathname.slice(1)) : undefined;
  return {
    host: u.hostname,
    port: Number(u.port || 6379),
    ...(u.password ? { password: decodeURIComponent(u.password) } : {}),
    ...(u.username && u.username !== 'default'
      ? { username: decodeURIComponent(u.username) }
      : {}),
    ...(db !== undefined && Number.isInteger(db) ? { db } : {}),
    ...(u.protocol === 'rediss:' ? { tls: {} } : {}),
  };
}
