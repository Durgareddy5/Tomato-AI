import {
  budgetKeys,
  budgetPeriods,
  newId,
  PERIOD_COUNTER_GRACE_MS,
  type UsageEvent,
} from '@tomato/core';
import { createPgPool, createRedis, writeUsageEvent, type PgClient } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisBudgetStore } from '../../apps/backend/gateway/src/billing/budget-store';
import { TEST_SCOPE, testUuid } from '../../apps/backend/gateway/src/test-support/test-ids';
import {
  EXCESS_WARN_AFTER_RUNS,
  RECONCILE_LOCK,
  Reconciler,
} from '../../apps/backend/trace-worker/src/modules/reconcile/reconciler';
import { hasInfra, integrationEnv } from './infra';

/**
 * Reconciliation against real Redis and Postgres (§7.2): counters are only
 * ever RAISED to the ledger (decided 2026-12-22).
 *
 * A fixed date in the future keeps the test away from any IST midnight, and
 * every counter expiry it sets lies ahead. Ledger rows live in one
 * transaction that is rolled back (the ledger is append-only).
 */
describe.skipIf(!hasInfra)('budget reconciliation (real Redis + Postgres)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-reconcile' });
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-reconcile',
  });
  const logs: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    service: 'it',
    level: 'info',
    destination: new Writable({
      write(chunk, _e, cb) {
        for (const line of String(chunk).split('\n')) if (line) logs.push(JSON.parse(line));
        cb();
      },
    }),
  });

  const T = Date.parse('2030-06-15T06:30:00.000Z'); // 12:00 IST, 15 June 2030
  const periods = budgetPeriods(T);
  const HOUR = 3_600_000;
  let client: PgClient;
  let pricingId: string;

  beforeAll(async () => {
    client = await pool.connect();
    await client.query('BEGIN');
    pricingId = await client
      .query<{ id: string }>(
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from, effective_to)
         VALUES ($1, 'test', $2, 0.17, 0.36, 92.3532, '2026-12-21', 'RBI', 'test',
                 '2026-12-22', '2026-01-01', NULL)
         RETURNING id`,
        [newId(), `reconcile-test-${newId()}`],
      )
      .then((r) => r.rows[0]!.id);
  });

  afterAll(async () => {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
    const keys: string[] = [];
    // Only this file's keys: other suites share Redis and may still be running.
    for (const pattern of [`budget:${TEST_SCOPE}-*`, `rl:${TEST_SCOPE}-*`]) {
      for await (const batch of redis.scanStream({ match: pattern, count: 500 })) {
        keys.push(...(batch as string[]));
      }
    }
    if (keys.length > 0) await redis.del(...keys);
    await redis.quit();
  });

  const reconciler = (teams: string[]) =>
    new Reconciler({ redis, db: client, logger, now: () => T, onlyTeams: teams });

  /** A charge of ₹0.002668083948 (2,669 micro-rupees rounded up) and 123 tokens. */
  const charge = (teamId: string, atMs: number) =>
    writeUsageEvent(client, {
      v: 1,
      type: 'settle',
      requestId: `req_${newId()}`,
      teamId,
      keyId: testUuid(),
      atMs: atMs + 900,
      requestAtMs: atMs,
      reserved: false,
      microInr: '2669',
      tokens: 123,
      charge: {
        provider: 'groq',
        model: 'openai/gpt-oss-20b',
        pricingId,
        usdInrRate: '92.3532',
        promptTokens: 81,
        cachedTokens: 0,
        completionTokens: 42,
        reasoningTokens: 0,
        costUsd: '0.000028890000',
        costInr: '0.0026680839480000',
        estimated: false,
      },
    } satisfies UsageEvent);

  /** The counters, read the way the gateway reads them. */
  async function counters(teamId: string) {
    const r = await new RedisBudgetStore(redis, () => T).admit({
      keyId: testUuid(),
      rpm: 1_000_000,
      teamId,
      requestId: `inspect-${newId()}`,
      periods,
    });
    if (!r.allowed) throw new Error('unexpectedly rate limited');
    return { daily: r.usage.daily, monthly: r.usage.monthly };
  }
  const setCounters = (teamId: string, daily: [number, number], monthly: [number, number]) => {
    const k = budgetKeys(teamId, periods);
    return redis
      .multi()
      .hset(k.daily, 'micro_inr', daily[0], 'tokens', daily[1])
      .hset(k.monthly, 'micro_inr', monthly[0], 'tokens', monthly[1])
      .exec();
  };

  it('Redis lost everything: counters are rebuilt from the ledger, today and this month', async () => {
    const team = testUuid();
    await charge(team, T - HOUR); // today
    await charge(team, T - 2 * HOUR); // today
    await charge(team, periods.monthly.startsAtMs + HOUR); // 1 June: this month, not today
    await charge(team, periods.monthly.startsAtMs - HOUR); // 31 May: last month, ignored

    const result = await reconciler([team]).runOnce();
    expect(result).toMatchObject({ teams: 1, excess: [] });
    expect(await counters(team)).toEqual({
      daily: { spentMicroInr: 2n * 2669n, spentTokens: 2 * 123 },
      monthly: { spentMicroInr: 3n * 2669n, spentTokens: 3 * 123 },
    });
    const k = budgetKeys(team, periods);
    expect(await redis.pexpiretime(k.daily)).toBe(periods.daily.endsAtMs + PERIOD_COUNTER_GRACE_MS);
    expect(await redis.pexpiretime(k.monthly)).toBe(
      periods.monthly.endsAtMs + PERIOD_COUNTER_GRACE_MS,
    );
  });

  it('a charge written straight to Postgres (Redis was down): only the missing part is added', async () => {
    const team = testUuid();
    await charge(team, T - HOUR);
    await charge(team, T - HOUR); // this one never reached Redis
    await setCounters(team, [2669, 123], [2669, 123]);

    const result = await reconciler([team]).runOnce();
    expect(
      !('skipped' in result) && result.raised.map((d) => [d.period, d.raisedMicroInr]),
    ).toEqual([
      ['daily', 2669n],
      ['monthly', 2669n],
    ]);
    expect(await counters(team)).toEqual({
      daily: { spentMicroInr: 5338n, spentTokens: 246 },
      monthly: { spentMicroInr: 5338n, spentTokens: 246 },
    });
    // Running again changes nothing: it is idempotent.
    expect(await reconciler([team]).runOnce()).toMatchObject({ raised: [], excess: [] });
  });

  it('a charge still on its way to Postgres is never counted twice; the counters converge', async () => {
    const team = testUuid();
    // In flight: charged in Redis, not yet in the ledger (2,669).
    // Direct: in the ledger, never in Redis (2,669).
    await charge(team, T - HOUR); // the direct one
    await setCounters(team, [2669, 123], [2669, 123]); // the in-flight one
    await reconciler([team]).runOnce();
    expect((await counters(team)).daily.spentMicroInr).toBe(2669n); // equal: nothing to add yet

    await charge(team, T - HOUR); // the in-flight charge reaches the ledger
    await reconciler([team]).runOnce();
    expect(await counters(team)).toEqual({
      daily: { spentMicroInr: 5338n, spentTokens: 246 }, // both, each exactly once
      monthly: { spentMicroInr: 5338n, spentTokens: 246 },
    });
  });

  it('Redis above the ledger is never lowered; it is reported, and a warning comes only once it persists', async () => {
    const team = testUuid();
    await charge(team, T - HOUR);
    await setCounters(team, [10_000, 500], [10_000, 500]);
    const r = reconciler([team]);
    const warnings = () =>
      logs.filter(
        (l) => l.teamId === team && String(l.msg).includes('above the ledger for several runs'),
      );

    for (let run = 1; run <= EXCESS_WARN_AFTER_RUNS + 1; run++) {
      const result = await r.runOnce();
      expect(!('skipped' in result) && result.excess.map((d) => d.period)).toEqual([
        'daily',
        'monthly',
      ]);
      expect(warnings()).toHaveLength(run < EXCESS_WARN_AFTER_RUNS ? 0 : 2); // once per period
    }
    expect((await counters(team)).daily).toEqual({ spentMicroInr: 10_000n, spentTokens: 500 });
  });

  it('only charges count: adjustments and shadow traffic (the platform account) do not', async () => {
    const team = testUuid();
    await charge(team, T - HOUR);
    await client.query(
      `INSERT INTO platform.usage_ledger
         (id, request_id, team_id, kind, pricing_id, usd_inr_rate,
          prompt_tokens, completion_tokens, cost_usd, cost_inr, note, created_at)
       VALUES ($1, $2, $3, 'adjustment', NULL, NULL, 0, 0, -0.01, -1, 'test correction', $4),
              ($5, $6, NULL, 'shadow', $7, 92.3532, 81, 42, 0.00002889, 0.002668083948, NULL, $4)`,
      [newId(), `req_${newId()}`, team, new Date(T - HOUR), newId(), `req_${newId()}`, pricingId],
    );
    await reconciler([team]).runOnce();
    expect((await counters(team)).daily).toEqual({ spentMicroInr: 2669n, spentTokens: 123 });
  });

  it('one reconciler at a time: a held lock skips the run; ours is released afterwards', async () => {
    const team = testUuid();
    await charge(team, T - HOUR);
    await redis.set(RECONCILE_LOCK, 'someone-else', 'PX', 5_000);
    try {
      expect(await reconciler([team]).runOnce()).toEqual({ skipped: 'locked' });
      expect(await redis.get(RECONCILE_LOCK)).toBe('someone-else'); // not ours to delete
    } finally {
      await redis.del(RECONCILE_LOCK);
    }
    expect(await reconciler([team]).runOnce()).toMatchObject({ teams: 1 });
    expect(await redis.exists(RECONCILE_LOCK)).toBe(0);
  });
});
