import { createRedis } from '@tomato/db';
import { afterAll, describe } from 'vitest';
import { RedisHealthStore } from '../../apps/backend/gateway/src/resilience/breaker-store';
import { healthStoreContract } from '../../apps/backend/gateway/src/resilience/health-store.contract';
import { hasInfra, integrationEnv } from './infra';

describe.skipIf(!hasInfra)('Redis health store (real Redis, Lua)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-health' });
  afterAll(async () => {
    // The suite only uses the fake provider `test`, never a real one.
    for (const pattern of ['cb:test:*', 'cool:test:*']) {
      const keys: string[] = [];
      for await (const batch of redis.scanStream({ match: pattern, count: 500 })) {
        keys.push(...(batch as string[]));
      }
      if (keys.length > 0) await redis.del(...keys);
    }
    await redis.quit();
  });

  // Same suite as the in-memory store: proves the Lua matches breaker-state.ts.
  healthStoreContract('redis', (clock) => new RedisHealthStore(redis, () => clock.now));
});
