import {
  budgetPeriods,
  newId,
  parseUsageEvent,
  USAGE_EVENT_FIELD,
  type UsageCharge,
} from '@tomato/core';
import {
  createPgPool,
  createRedis,
  writeUsageEvent,
  type PgClient,
  type Queryable,
} from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  deadLetterStream,
  LEDGER_GROUP,
  LedgerConsumer,
  type RunInTransaction,
} from '../../apps/backend/trace-worker/src/modules/ledger/ledger-consumer';
import { RedisBudgetStore } from '../../apps/backend/gateway/src/billing/budget-store';
import {
  TEST_FILE_TAG,
  TEST_SCOPE,
  testRequestId,
  testUuid,
} from '../../apps/backend/gateway/src/test-support/test-ids';
import { hasInfra, integrationEnv } from './infra';

/**
 * The ledger writer end to end (§7.2, §10.3): the gateway's real Redis
 * scripts write the stream, the consumer writes Postgres.
 *
 * Nothing is committed: the ledger is append-only, so all database work runs
 * in ONE transaction that is rolled back at the end. The consumer's own
 * transactions become savepoints inside it (same semantics: a failed batch
 * rolls back to where it started).
 */
describe.skipIf(!hasInfra)('ledger consumer (real Redis + Postgres)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-ledger' });
  const blockingRedis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-ledger-b' });
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-ledger-consumer',
  });
  const silent = createLogger({
    service: 'it',
    level: 'silent',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const streams: string[] = [];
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
        [newId(), `consumer-test-${newId()}`],
      )
      .then((r) => r.rows[0]!.id);
  });

  afterAll(async () => {
    await client.query('ROLLBACK');
    client.release();
    await pool.end();
    const keys = [...streams, ...streams.map(deadLetterStream)];
    // Only this file's keys: other suites share Redis and may still be running.
    for (const pattern of [`budget:${TEST_SCOPE}-*`, `settle:test-${TEST_FILE_TAG}-*`]) {
      for await (const batch of redis.scanStream({ match: pattern, count: 500 })) {
        keys.push(...(batch as string[]));
      }
    }
    if (keys.length > 0) await redis.del(...keys);
    await Promise.all([redis.quit(), blockingRedis.quit()]);
  });

  /** A transaction = a savepoint in the outer, rolled-back transaction. */
  const savepoints = (failNext: { error?: Error } = {}): RunInTransaction => {
    return async (fn) => {
      if (failNext.error) {
        const error = failNext.error;
        delete failNext.error;
        throw error;
      }
      await client.query('SAVEPOINT tx');
      try {
        const result = await fn(client as Queryable);
        await client.query('RELEASE SAVEPOINT tx');
        return result;
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT tx');
        await client.query('RELEASE SAVEPOINT tx');
        throw error;
      }
    };
  };

  /** A fresh stream, a store writing to it, and a consumer reading it. */
  async function setup(over: { claimIdleMs?: number; runInTransaction?: RunInTransaction } = {}) {
    const stream = `usage:test-${randomUUID()}`;
    streams.push(stream);
    const consumer = (name = 'worker-1') =>
      new LedgerConsumer({
        redis,
        blockingRedis,
        runInTransaction: over.runInTransaction ?? savepoints(),
        logger: silent,
        stream,
        consumer: name,
        batchSize: 100,
        blockMs: 50,
        claimIdleMs: over.claimIdleMs ?? 60_000,
      });
    const c = consumer();
    await c.ensureGroup();
    return { stream, store: new RedisBudgetStore(redis, Date.now, stream), consumer, c };
  }

  const T0 = Date.now();
  const periods = budgetPeriods(T0);
  const budgets = {
    daily: null,
    monthly: { limitMicroInr: 1_000_000n, limitTokens: null, warnPct: 80 },
  };
  const charge = (pid = () => pricingId): UsageCharge => ({
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    pricingId: pid(),
    usdInrRate: '92.3532',
    promptTokens: 81,
    cachedTokens: 0,
    completionTokens: 42,
    reasoningTokens: 0,
    costUsd: '0.000028890000',
    costInr: '0.0026680839480000',
    estimated: false,
  });

  /** One request through the real store: reserve, then settle with a charge. */
  async function request(store: RedisBudgetStore, c?: UsageCharge) {
    const r = { teamId: testUuid(), keyId: testUuid(), requestId: testRequestId() };
    await store.reserve({
      ...r,
      microInr: 600_000n,
      tokens: 4352,
      expiresAtMs: T0 + 300_000,
      budgets,
      periods,
    });
    await store.settle({
      ...r,
      requestAtMs: T0,
      reserved: true,
      microInr: 2669n,
      tokens: 123,
      ...(c && { charge: c }),
      periods,
    });
    return r;
  }

  const ledgerRows = (requestId: string) =>
    client
      .query('SELECT cost_inr FROM platform.usage_ledger WHERE request_id = $1', [requestId])
      .then((r) => r.rows);
  const reservationStatus = (requestId: string) =>
    client
      .query('SELECT status FROM platform.usage_reservations WHERE request_id = $1', [requestId])
      .then((r) => r.rows[0]?.status as string | undefined);
  const pendingCount = async (stream: string) =>
    ((await redis.xpending(stream, LEDGER_GROUP)) as [number, ...unknown[]])[0];

  it('store -> stream -> ledger: exact rows, then the stream is empty (acknowledged and trimmed)', async () => {
    const { stream, store, c } = await setup();
    const r = await request(store, charge());
    expect(await redis.xlen(stream)).toBe(2); // reserve + settle

    expect(await c.readNew()).toEqual({ written: 2, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await ledgerRows(r.requestId)).toEqual([{ cost_inr: '0.0026680839480000' }]);
    expect(await reservationStatus(r.requestId)).toBe('settled');
    expect(await redis.xlen(stream)).toBe(0);
    expect(await pendingCount(stream)).toBe(0);
  });

  it('entries that are not valid events go to the dead letters; the valid ones are written', async () => {
    const { stream, store, c } = await setup();
    await redis.xadd(stream, '*', USAGE_EVENT_FIELD, '{not json');
    await redis.xadd(stream, '*', 'other', 'field');
    const r = await request(store, charge());

    expect(await c.readNew()).toEqual({ written: 2, deadLettered: 2, dropped: 0, pending: 0 });
    expect(await ledgerRows(r.requestId)).toHaveLength(1);
    const dead = await redis.xrange(deadLetterStream(stream), '-', '+');
    expect(dead).toHaveLength(2);
    for (const [, fields] of dead) {
      expect(fields).toContain('source_id');
      expect(fields[fields.indexOf('reason') + 1]).toBe('not a valid usage event');
    }
    expect(await redis.xlen(stream)).toBe(0);
  });

  it('one event a constraint rejects (unknown price) is isolated: the rest of the batch is written', async () => {
    const { stream, store, c } = await setup();
    const good1 = await request(store, charge());
    const bad = await request(
      store,
      charge(() => newId()),
    );
    const good2 = await request(store, charge());

    expect(await c.readNew()).toEqual({ written: 5, deadLettered: 1, dropped: 0, pending: 0 });
    expect(await ledgerRows(good1.requestId)).toHaveLength(1);
    expect(await ledgerRows(good2.requestId)).toHaveLength(1);
    expect(await ledgerRows(bad.requestId)).toEqual([]);
    expect(await reservationStatus(bad.requestId)).toBe('held'); // its reserve was written
    const [[, fields]] = (await redis.xrange(deadLetterStream(stream), '-', '+')) as [
      [string, string[]],
    ];
    expect(fields[fields.indexOf('reason') + 1]).toMatch(/foreign key/);
    expect(await redis.xlen(stream)).toBe(0);
  });

  it('the database is down: nothing is acknowledged; the entries are retried later, once', async () => {
    const failNext = { error: new Error('Connection terminated unexpectedly') };
    const { stream, store, c } = await setup({
      claimIdleMs: 0,
      runInTransaction: savepoints(failNext),
    });
    const r = await request(store, charge());

    expect(await c.readNew()).toEqual({ written: 0, deadLettered: 0, dropped: 0, pending: 2 });
    expect(await ledgerRows(r.requestId)).toEqual([]);
    expect(await pendingCount(stream)).toBe(2);

    expect(await c.claimStale()).toEqual({ written: 2, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await ledgerRows(r.requestId)).toHaveLength(1);
    expect(await pendingCount(stream)).toBe(0);
    expect(await redis.xlen(stream)).toBe(0);
  });

  it('a worker crashed after its commit, before acknowledging: another takes over, still one charge', async () => {
    const { stream, store, consumer } = await setup({ claimIdleMs: 0 });
    const r = await request(store, charge());
    // worker-a reads the entries and commits them, then dies before XACK.
    const reply = (await redis.xreadgroup(
      'GROUP',
      LEDGER_GROUP,
      'worker-a',
      'COUNT',
      10,
      'STREAMS',
      stream,
      '>',
    )) as Array<[string, Array<[string, string[]]>]>;
    for (const [, fields] of reply[0]![1]) {
      await writeUsageEvent(client, parseUsageEvent(fields[1]!)!);
    }

    const b = consumer('worker-b');
    expect(await b.claimStale()).toEqual({ written: 2, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await ledgerRows(r.requestId)).toHaveLength(1); // idempotent: not charged twice
    expect(await pendingCount(stream)).toBe(0);
  });

  it('an entry deleted while pending is simply released from the pending list', async () => {
    const { stream, store, consumer } = await setup({ claimIdleMs: 0 });
    await request(store); // reserve + release (no charge)
    const reply = (await redis.xreadgroup(
      'GROUP',
      LEDGER_GROUP,
      'worker-a',
      'COUNT',
      10,
      'STREAMS',
      stream,
      '>',
    )) as Array<[string, Array<[string, string[]]>]>;
    await redis.xdel(stream, ...reply[0]![1].map(([id]) => id));

    expect(await consumer('worker-b').claimStale()).toEqual({
      written: 0,
      deadLettered: 0,
      dropped: 0,
      pending: 0,
    });
    expect(await pendingCount(stream)).toBe(0);
  });

  it('the group starts from the first entry: events written before the worker existed are not lost', async () => {
    const stream = `usage:test-${randomUUID()}`;
    streams.push(stream);
    const store = new RedisBudgetStore(redis, Date.now, stream);
    const r = await request(store, charge());
    const c = new LedgerConsumer({
      redis,
      blockingRedis,
      runInTransaction: savepoints(),
      logger: silent,
      stream,
      consumer: 'late-worker',
      batchSize: 100,
      blockMs: 50,
      claimIdleMs: 60_000,
    });
    await c.ensureGroup();
    await c.ensureGroup(); // a second worker starting: the existing group is kept
    expect(await c.readNew()).toEqual({ written: 2, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await ledgerRows(r.requestId)).toHaveLength(1);
  });
});
