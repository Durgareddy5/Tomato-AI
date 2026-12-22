import { createRedis } from '@tomato/db';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  budgetStoreContract,
  CONTRACT_T0,
  monthlyBudget,
} from '../../apps/backend/gateway/src/billing/budget-store.contract';
import { budgetKeys, RedisBudgetStore } from '../../apps/backend/gateway/src/billing/budget-store';
import { budgetPeriods } from '../../apps/backend/gateway/src/billing/periods';
import { hasInfra, integrationEnv } from './infra';

const periods = budgetPeriods(CONTRACT_T0);

describe.skipIf(!hasInfra)('Redis budget store (real Redis, Lua)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-budget' });
  const replicas = Array.from({ length: 5 }, (_, i) =>
    createRedis({ url: integrationEnv.redisUrl ?? '', name: `it-budget-${i}` }),
  );

  afterAll(async () => {
    for (const pattern of ['budget:test-*', 'rl:test-*', 'settle:test-*']) {
      const keys: string[] = [];
      for await (const batch of redis.scanStream({ match: pattern, count: 500 })) {
        keys.push(...(batch as string[]));
      }
      if (keys.length > 0) await redis.del(...keys);
    }
    await Promise.all([redis, ...replicas].map((r) => r.quit()));
  });

  // The same suite as the in-memory store: proves the Lua and the TypeScript agree.
  budgetStoreContract('redis', (clock) => new RedisBudgetStore(redis, () => clock.now));

  const store = new RedisBudgetStore(redis, () => CONTRACT_T0);
  const teamId = () => `test-${randomUUID()}`;
  const rid = () => `test-${randomUUID()}`;

  it('the RPM window is one sorted set per key that expires with the window', async () => {
    const keyId = `test-${randomUUID()}`;
    await store.admit({ keyId, rpm: 5, teamId: teamId(), requestId: rid(), periods });
    expect(await redis.zcard(`rl:${keyId}`)).toBe(1);
    expect(await redis.pttl(`rl:${keyId}`)).toBeGreaterThan(59_000);
  });

  it('settle removes the reservation entries and sets period expiry to period end + 24 h', async () => {
    const team = teamId();
    const id = rid();
    await store.reserve({
      teamId: team,
      requestId: id,
      microInr: 5n,
      tokens: 5,
      expiresAtMs: CONTRACT_T0 + 300_000,
      budgets: monthlyBudget(1_000_000n),
      periods,
    });
    const k = budgetKeys(team, periods);
    expect(await redis.hlen(k.resv)).toBe(1);
    expect(await redis.zscore(k.resvExp, id)).toBe(String(CONTRACT_T0 + 300_000));
    await store.settle({ teamId: team, requestId: id, microInr: 3n, tokens: 3, periods });
    expect(await redis.hlen(k.resv)).toBe(0);
    expect(await redis.zcard(k.resvExp)).toBe(0);
    expect(await redis.pexpiretime(k.daily)).toBe(periods.daily.endsAtMs + 86_400_000);
    expect(await redis.pexpiretime(k.monthly)).toBe(periods.monthly.endsAtMs + 86_400_000);
    expect(await redis.exists(`settle:${id}`)).toBe(1);
  });

  it('50 parallel reservations from 5 replicas never exceed the budget', async () => {
    const team = teamId();
    const budgets = monthlyBudget(1_000_000n);
    const stores = replicas.map((r) => new RedisBudgetStore(r, () => CONTRACT_T0));
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        stores[i % stores.length]!.reserve({
          teamId: team,
          requestId: rid(),
          microInr: 30_000n,
          tokens: 0,
          expiresAtMs: CONTRACT_T0 + 300_000,
          budgets,
          periods,
        }),
      ),
    );
    // 33 x ₹0.03 = ₹0.99 fits; a 34th would make ₹1.02.
    expect(results.filter(Boolean)).toHaveLength(33);
    expect(await redis.hget(budgetKeys(team, periods).held, 'micro_inr')).toBe('990000');
  });
});
