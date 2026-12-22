import { createRedis } from '@tomato/db';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  headroomOf,
  NO_BUDGETS,
  type TeamBudgets,
} from '../../apps/backend/gateway/src/billing/budget-limits';
import {
  budgetKeys,
  RedisBudgetStore,
  type AdmitResult,
} from '../../apps/backend/gateway/src/billing/budget-store';
import { budgetPeriods } from '../../apps/backend/gateway/src/billing/periods';
import { hasInfra, integrationEnv } from './infra';

const T0 = Date.parse('2026-12-22T10:00:00Z');
const periods = budgetPeriods(T0);
const RUPEE = 1_000_000n; // micro-INR

const monthly = (limitMicroInr: bigint | null, limitTokens: number | null = null): TeamBudgets => ({
  daily: null,
  monthly: { limitMicroInr, limitTokens, warnPct: 80 },
});

describe.skipIf(!hasInfra)('Redis budget store (real Redis, Lua)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-budget' });
  const clock = { now: T0 };
  const store = new RedisBudgetStore(redis, () => clock.now);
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

  const ids = () => ({ teamId: `test-${randomUUID()}`, keyId: `test-${randomUUID()}` });
  const rid = () => `test-${randomUUID()}`;
  const admit = (team: { teamId: string; keyId: string }, rpm = 1000) =>
    store.admit({ ...team, rpm, requestId: rid(), periods });
  const usageOf = async (team: { teamId: string; keyId: string }) => {
    const r = await admit(team);
    if (!r.allowed) throw new Error('unexpectedly rate limited');
    return r;
  };
  const reserve = (
    teamId: string,
    requestId: string,
    microInr: bigint,
    budgets: TeamBudgets,
    tokens = 0,
    s = store,
  ) =>
    s.reserve({
      teamId,
      requestId,
      microInr,
      tokens,
      expiresAtMs: clock.now + 300_000,
      budgets,
      periods,
    });

  it('per-key RPM: a sliding 60 s window; a refused request does not use a slot', async () => {
    clock.now = T0;
    const team = ids();
    const results: AdmitResult[] = [];
    for (const dt of [0, 1000, 2000]) {
      clock.now = T0 + dt;
      results.push(await admit(team, 3));
    }
    expect(results.map((r) => [r.allowed, r.rateLimit.remaining])).toEqual([
      [true, 2],
      [true, 1],
      [true, 0],
    ]);

    clock.now = T0 + 5000;
    const refused = await admit(team, 3);
    expect(refused).toEqual({
      allowed: false,
      rateLimit: { limit: 3, remaining: 0, resetMs: 55_000 }, // the first request leaves at T0+60 s
    });
    expect(await redis.zcard(`rl:${team.keyId}`)).toBe(3);

    clock.now = T0 + 60_000; // the first request has left the window
    const again = await admit(team, 3);
    expect(again.allowed).toBe(true);
    expect(again.rateLimit.remaining).toBe(0);
    clock.now = T0;
  });

  it('a new team reads all-zero counters', async () => {
    const r = await usageOf(ids());
    expect(r.allowed && r.usage).toEqual({
      held: { microInr: 0n, tokens: 0 },
      daily: { spentMicroInr: 0n, spentTokens: 0 },
      monthly: { spentMicroInr: 0n, spentTokens: 0 },
    });
    expect(r.allowed && r.expired).toEqual([]);
  });

  it('reserves only what fits: an exact fit passes, one micro-rupee more does not', async () => {
    const team = ids();
    const budgets = monthly(RUPEE);
    expect(await reserve(team.teamId, rid(), 600_000n, budgets)).toBe(true);
    expect(await reserve(team.teamId, rid(), 400_001n, budgets)).toBe(false);
    expect(await reserve(team.teamId, rid(), 400_000n, budgets)).toBe(true);
    const r = await usageOf(team);
    expect(r.allowed && r.usage.held).toEqual({ microInr: RUPEE, tokens: 0 });
    expect(r.allowed && headroomOf(budgets, r.usage)).toEqual({ microInr: 0n, tokens: null });
  });

  it('with no limit, any amount is reserved', async () => {
    const team = ids();
    expect(await reserve(team.teamId, rid(), 10n ** 15n, NO_BUDGETS, 10_000_000)).toBe(true);
  });

  it("re-reserving replaces the request's amount (fallback): shrinking always works, growing must fit", async () => {
    const team = ids();
    const budgets = monthly(RUPEE);
    const id = rid();
    const held = async () => {
      const r = await usageOf(team);
      return r.allowed && r.usage.held.microInr;
    };
    expect(await reserve(team.teamId, id, 600_000n, budgets)).toBe(true);
    expect(await reserve(team.teamId, id, 200_000n, budgets)).toBe(true);
    expect(await held()).toBe(200_000n);
    expect(await reserve(team.teamId, id, 1_000_000n, budgets)).toBe(true);
    expect(await reserve(team.teamId, id, 1_000_001n, budgets)).toBe(false);
    expect(await held()).toBe(1_000_000n); // the refused change left it as it was
  });

  it('token limits work the same way, per period', async () => {
    const team = ids();
    const budgets: TeamBudgets = {
      daily: { limitMicroInr: null, limitTokens: 1000, warnPct: 80 },
      monthly: null,
    };
    expect(await reserve(team.teamId, rid(), 1n, budgets, 600)).toBe(true);
    expect(await reserve(team.teamId, rid(), 1n, budgets, 401)).toBe(false);
    expect(await reserve(team.teamId, rid(), 1n, budgets, 400)).toBe(true);
  });

  it('settle charges the actual cost to both periods and releases the reservation, exactly once', async () => {
    const team = ids();
    const id = rid();
    expect(await reserve(team.teamId, id, 500_000n, monthly(RUPEE), 1000)).toBe(true);
    const charge = { teamId: team.teamId, requestId: id, periods };
    expect(await store.settle({ ...charge, microInr: 123_456n, tokens: 789 })).toBe(true);
    // A retry, or a second finalizer, must not charge again.
    expect(await store.settle({ ...charge, microInr: 123_456n, tokens: 789 })).toBe(false);

    const r = await usageOf(team);
    expect(r.allowed && r.usage).toEqual({
      held: { microInr: 0n, tokens: 0 },
      daily: { spentMicroInr: 123_456n, spentTokens: 789 },
      monthly: { spentMicroInr: 123_456n, spentTokens: 789 },
    });
    const k = budgetKeys(team.teamId, periods);
    expect(await redis.hlen(k.resv)).toBe(0);
    expect(await redis.zcard(k.resvExp)).toBe(0);
    // Period counters expire a day after their period ends (IST).
    expect(await redis.pexpiretime(k.daily)).toBe(periods.daily.endsAtMs + 86_400_000);
    expect(await redis.pexpiretime(k.monthly)).toBe(periods.monthly.endsAtMs + 86_400_000);
  });

  it('a failed request releases its reservation by settling zero', async () => {
    const team = ids();
    const id = rid();
    await reserve(team.teamId, id, 700_000n, monthly(RUPEE), 50);
    expect(
      await store.settle({ teamId: team.teamId, requestId: id, microInr: 0n, tokens: 0, periods }),
    ).toBe(true);
    const r = await usageOf(team);
    expect(r.allowed && r.usage.held).toEqual({ microInr: 0n, tokens: 0 });
    expect(r.allowed && r.usage.monthly).toEqual({ spentMicroInr: 0n, spentTokens: 0 });
  });

  it("a crashed request's reservation expires: the next admit releases it; a late settle still charges, once", async () => {
    const team = ids();
    const id = rid();
    clock.now = T0;
    await store.reserve({
      teamId: team.teamId,
      requestId: id,
      microInr: 300_000n,
      tokens: 100,
      expiresAtMs: T0 + 1000,
      budgets: monthly(RUPEE),
      periods,
    });
    clock.now = T0 + 2000;
    const r = await usageOf(team);
    expect(r.allowed && r.expired).toEqual([id]);
    expect(r.allowed && r.usage.held).toEqual({ microInr: 0n, tokens: 0 });

    expect(
      await store.settle({
        teamId: team.teamId,
        requestId: id,
        microInr: 1000n,
        tokens: 10,
        periods,
      }),
    ).toBe(true);
    const after = await usageOf(team);
    expect(after.allowed && after.usage.held).toEqual({ microInr: 0n, tokens: 0 }); // never negative
    expect(after.allowed && after.usage.monthly).toEqual({ spentMicroInr: 1000n, spentTokens: 10 });
    clock.now = T0;
  });

  it('50 parallel reservations from 5 replicas never exceed the budget', async () => {
    const team = ids();
    const budgets = monthly(RUPEE);
    const stores = replicas.map((r) => new RedisBudgetStore(r, () => clock.now));
    const results = await Promise.all(
      Array.from({ length: 50 }, (_, i) =>
        reserve(team.teamId, rid(), 30_000n, budgets, 0, stores[i % stores.length]),
      ),
    );
    // 33 x ₹0.03 = ₹0.99 fits; a 34th would make ₹1.02.
    expect(results.filter(Boolean)).toHaveLength(33);
    const r = await usageOf(team);
    expect(r.allowed && r.usage.held.microInr).toBe(990_000n);
  });

  it('is exact at the largest budget we accept (₹1,000,000,000)', async () => {
    const team = ids();
    const limit = 1_000_000_000n * RUPEE; // 10^15 micro-INR
    const id = rid();
    expect(await reserve(team.teamId, id, limit - 1n, monthly(limit))).toBe(true);
    expect(await reserve(team.teamId, rid(), 2n, monthly(limit))).toBe(false);
    expect(await reserve(team.teamId, rid(), 1n, monthly(limit))).toBe(true);
    await store.settle({
      teamId: team.teamId,
      requestId: id,
      microInr: limit - 1n,
      tokens: 0,
      periods,
    });
    const r = await usageOf(team);
    expect(r.allowed && r.usage.monthly.spentMicroInr).toBe(999_999_999_999_999n);
    expect(r.allowed && r.usage.held.microInr).toBe(1n);
  });
});
