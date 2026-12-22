import { Redis, type RedisOptions } from 'ioredis';
import type { Logger } from '@tomato/observability';

export type { Redis };

export interface CreateRedisOptions {
  url: string;
  /** Connection name, shown in `CLIENT LIST`. */
  name: string;
  /**
   * Hot-path mode: when Redis is unreachable, commands fail immediately instead
   * of queueing in memory. The gateway then degrades gracefully (§14) rather
   * than letting requests pile up behind a dead connection.
   */
  failFast?: boolean;
  logger?: Logger;
}

export function createRedis(options: CreateRedisOptions): Redis {
  const config: RedisOptions = {
    connectionName: options.name,
    lazyConnect: false,
    // Reconnect with capped backoff: 50 ms, 100 ms, ... up to 2 s.
    retryStrategy: (attempt) => Math.min(attempt * 50, 2_000),
    ...(options.failFast
      ? { enableOfflineQueue: false, maxRetriesPerRequest: 0, commandTimeout: 200 }
      : { maxRetriesPerRequest: 3 }),
  };

  const redis = new Redis(options.url, config);

  redis.on('error', (error) => {
    options.logger?.warn({ err: error, redis: options.name }, 'redis connection error');
  });

  return redis;
}
