import {
  emptyHistogram,
  encodeTraceEvent,
  histogramQuantile,
  recordLatency,
  TRACE_EVENT_FIELD,
  type TraceEvent,
} from '@tomato/core';
import { createPgPool, createRedis, withTransaction, type PgClient } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import {
  deadLetterStream,
  type RunInTransaction,
} from '../../apps/backend/trace-worker/src/modules/ledger/ledger-consumer';
import {
  TRACE_GROUP,
  TraceConsumer,
} from '../../apps/backend/trace-worker/src/modules/traces/trace-consumer';
import { StreamConsumer } from '../../apps/backend/trace-worker/src/modules/stream/stream-consumer';
import { TraceMaintenance } from '../../apps/backend/trace-worker/src/modules/traces/trace-maintenance';
import { TracePartitions } from '../../apps/backend/trace-worker/src/modules/traces/trace-partitions';
import { writeTraceBatch } from '../../apps/backend/trace-worker/src/modules/traces/trace-store';
import {
  TEST_FILE_TAG,
  TEST_SCOPE,
  testRequestId,
  testUuid,
} from '../../apps/backend/gateway/src/test-support/test-ids';
import { DDL_TEST_TIMEOUT_MS, hasInfra, integrationEnv, lockTraceTables } from './infra';

/**
 * The trace writer end to end (§10.3): stream entries -> obs.traces,
 * obs.trace_attempts and obs.metrics_rollup_1m, on real Redis and Postgres.
 *
 * Rows are committed (a file-long open transaction would hold locks on
 * obs.traces that block the schema tests creating partitions); afterAll
 * deletes this file's rows only: request ids test-<tag>-*, teams of
 * TEST_SCOPE. Events arrive today, whose partition always exists.
 */
describe.skipIf(!hasInfra)('trace consumer (real Redis + Postgres)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-traces' });
  const blockingRedis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-traces-b' });
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-trace-consumer',
  });
  const silent = createLogger({
    service: 'it',
    level: 'silent',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const streams: string[] = [];

  afterAll(async () => {
    await pool.query(`DELETE FROM obs.trace_attempts WHERE request_id LIKE $1`, [
      `test-${TEST_FILE_TAG}-%`,
    ]);
    await pool.query(`DELETE FROM obs.traces WHERE request_id LIKE $1`, [
      `test-${TEST_FILE_TAG}-%`,
    ]);
    await pool.query(`DELETE FROM obs.metrics_rollup_1m WHERE team_id::text LIKE $1`, [
      `${TEST_SCOPE}-%`,
    ]);
    await pool.end();
    const keys = [
      ...streams,
      ...streams.map(deadLetterStream),
      ...streams.map((s) => `${s}:stats`),
    ];
    if (keys.length > 0) await redis.del(...keys);
    await Promise.all([redis.quit(), blockingRedis.quit()]);
  });

  const realTransactions: RunInTransaction = (fn) => withTransaction(pool, fn);

  async function setup(
    over: { claimIdleMs?: number; runInTransaction?: RunInTransaction; now?: () => number } = {},
  ) {
    const stream = `traces:test-${randomUUID()}`;
    streams.push(stream);
    const consumer = (name = 'worker-1') =>
      new TraceConsumer({
        redis,
        blockingRedis,
        runInTransaction: over.runInTransaction ?? realTransactions,
        partitions: new TracePartitions(pool),
        logger: silent,
        stream,
        consumer: name,
        batchSize: 100,
        blockMs: 50,
        claimIdleMs: over.claimIdleMs ?? 60_000,
        retentionDays: 30,
        statsKey: `${stream}:stats`, // never the real traces:stats
        ...(over.now && { now: over.now }),
      });
    const c = consumer();
    await c.ensureGroup();
    const publish = (event: TraceEvent) =>
      redis.xadd(stream, '*', TRACE_EVENT_FIELD, encodeTraceEvent(event));
    return { stream, c, consumer, publish };
  }

  // One whole minute of today: every event of a test lands in the same rollup row.
  const MINUTE = Math.floor(Date.now() / 60_000) * 60_000;

  const event = (team: string, over: Partial<TraceEvent> = {}): TraceEvent => ({
    v: 1,
    requestId: testRequestId(),
    // Random ids: nothing shared with other suites' rows.
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    atMs: MINUTE + 1_000,
    teamId: team,
    keyId: testUuid(),
    keyPrefix: 'tk_live_AbCd',
    route: 'refund-agent',
    status: 'success',
    httpStatus: 200,
    stream: false,
    requestedModel: 'auto',
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    fallback: false,
    attempts: [
      { provider: 'gemini', model: 'gemini-x', outcome: 'chaos', ms: 0.2, retry: false },
      { provider: 'groq', model: 'openai/gpt-oss-20b', outcome: 'ok', ms: 400, retry: false },
    ],
    skipped: [{ model: 'qwen', provider: 'groq', reason: 'breaker_open' }],
    chaos: ['gemini'],
    maxTokens: 200,
    maxTokensSource: 'client',
    finishReason: 'stop',
    usage: {
      promptTokens: 10,
      cachedTokens: 2,
      completionTokens: 20,
      reasoningTokens: 5,
      costInr: '0.0026911722480000',
      estimated: false,
    },
    latencyMs: 420.5,
    providerMs: 400.2,
    overheadMs: 20.3,
    timings: { auth: 0.5, admit: 1.2 },
    ...over,
  });

  const traceRow = (requestId: string) =>
    pool.query(`SELECT * FROM obs.traces WHERE request_id = $1`, [requestId]).then((r) => r.rows);
  const attempts = (requestId: string) =>
    pool
      .query(
        `SELECT attempt_no, provider, outcome, duration_ms, team_id
           FROM obs.trace_attempts WHERE request_id = $1 ORDER BY attempt_no`,
        [requestId],
      )
      .then((r) => r.rows);
  const rollups = (team: string) =>
    pool
      .query(`SELECT * FROM obs.metrics_rollup_1m WHERE team_id = $1 ORDER BY minute, provider`, [
        team,
      ])
      .then((r) => r.rows);
  const pendingCount = async (stream: string) =>
    ((await redis.xpending(stream, TRACE_GROUP)) as [number])[0];

  it('stream -> trace row, attempts, rollup: exact values; the stream is then empty', async () => {
    const team = testUuid();
    const { stream, c, publish } = await setup();
    const e = event(team);
    await publish(e);

    expect(await c.readNew()).toEqual({ written: 1, deadLettered: 0, dropped: 0, pending: 0 });
    const [row] = await traceRow(e.requestId);
    expect(row).toMatchObject({
      created_at: new Date(e.atMs),
      team_id: team,
      status: 'success',
      http_status: 200,
      provider: 'groq',
      fallback_used: false,
      attempt_count: 2,
      skipped: e.skipped,
      chaos: ['gemini'],
      max_tokens: 200,
      prompt_tokens: 10,
      reasoning_tokens: 5,
      cost_inr: '0.0026911722480000', // the ledger's exact figure
      latency_ms: 420.5,
      timings: { auth: 0.5, admit: 1.2 },
    });
    expect(await attempts(e.requestId)).toEqual([
      { attempt_no: 1, provider: 'gemini', outcome: 'chaos', duration_ms: 0.2, team_id: team },
      { attempt_no: 2, provider: 'groq', outcome: 'ok', duration_ms: 400, team_id: team },
    ]);
    const [r] = await rollups(team);
    const latency = emptyHistogram();
    recordLatency(latency, 420.5);
    expect(r).toMatchObject({
      minute: new Date(MINUTE),
      provider: 'groq',
      model: 'openai/gpt-oss-20b',
      route: 'refund-agent',
      requests: 1,
      successes: 1,
      prompt_tokens: '10', // bigint columns come back as strings
      cost_inr: '0.0026911722480000',
      latency_sum_ms: 420.5,
      latency_hist: latency,
    });
    expect(await redis.xlen(stream)).toBe(0);
    expect(await pendingCount(stream)).toBe(0);
  });

  it('a worker crashed after its commit, before XACK: the redelivery adds no row and no count', async () => {
    const team = testUuid();
    const { stream, consumer, publish } = await setup({ claimIdleMs: 0 });
    const events = [event(team), event(team, { latencyMs: 900 })];
    for (const e of events) await publish(e);

    // worker-a reads and commits, then dies before acknowledging.
    await redis.xreadgroup('GROUP', TRACE_GROUP, 'worker-a', 'COUNT', 10, 'STREAMS', stream, '>');
    await withTransaction(pool, (db) => writeTraceBatch(db, events));
    expect(await pendingCount(stream)).toBe(2);

    expect(await consumer('worker-b').claimStale()).toEqual({
      written: 2,
      deadLettered: 0,
      dropped: 0,
      pending: 0,
    });
    for (const e of events) expect(await traceRow(e.requestId)).toHaveLength(1);
    expect(await attempts(events[0]!.requestId)).toHaveLength(2);
    const [r] = await rollups(team);
    expect(r).toMatchObject({ requests: 2, successes: 2, latency_sum_ms: 1_320.5 });
    expect((r.latency_hist as number[]).reduce((a, b) => a + b)).toBe(2); // not 4
    expect(await pendingCount(stream)).toBe(0);
  });

  it('the same event twice in one batch (a gateway resend) is stored and counted once', async () => {
    const team = testUuid();
    const { c, publish } = await setup();
    const e = event(team);
    await publish(e);
    await publish(e);

    expect(await c.readNew()).toEqual({ written: 2, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await traceRow(e.requestId)).toHaveLength(1);
    expect(await attempts(e.requestId)).toHaveLength(2);
    expect((await rollups(team))[0]).toMatchObject({ requests: 1 });
  });

  it('batches in the same minute add up: counters, exact ₹ and histograms (successes only)', async () => {
    const team = testUuid();
    const { c, publish } = await setup();
    const latencies = [120, 340, 560, 780, 3_000];
    for (const ms of latencies) await publish(event(team, { latencyMs: ms }));
    expect((await c.readNew()).written).toBe(5);
    await publish(
      event(team, { status: 'rate_limited', httpStatus: 429, latencyMs: 1, usage: undefined }),
    );
    await publish(
      event(team, {
        status: 'provider_failed',
        httpStatus: 502,
        latencyMs: 30_000,
        usage: undefined,
      }),
    );
    await publish(event(team, { status: 'client_aborted', httpStatus: 499, latencyMs: 2 }));
    expect((await c.readNew()).written).toBe(3);

    const [r] = await rollups(team);
    expect(r).toMatchObject({
      requests: 8,
      successes: 5,
      errors_429: 1,
      errors_5xx: 1,
      client_aborted: 1,
      errors_4xx: 0,
      prompt_tokens: '60', // 5 successes + the abort (billed); the two errors had no usage
      cost_inr: '0.0161470334880000', // 6 x 0.0026911722480000, exactly
      latency_sum_ms: 4_800,
    });
    // The merged histogram is the same as one built from the five successes.
    const expected = emptyHistogram();
    for (const ms of latencies) recordLatency(expected, ms);
    expect(r.latency_hist).toEqual(expected);
    // p50 of the five is 560; read from buckets it is within 9.05% (§10.4).
    const p50 = histogramQuantile(r.latency_hist as number[], 0.5)!;
    expect(Math.abs(p50 - 560) / 560).toBeLessThan(0.0905);
  });

  it('bad entries go to the (capped) dead letters; the good ones are written', async () => {
    const team = testUuid();
    const { stream, c, publish } = await setup();
    await redis.xadd(stream, '*', TRACE_EVENT_FIELD, '{not json');
    await redis.xadd(stream, '*', 'other', 'field');
    const good = event(team);
    await publish(good);
    const future = event(team, { atMs: Date.now() + 5 * 86_400_000 });
    await publish(future);

    expect(await c.readNew()).toEqual({ written: 1, deadLettered: 3, dropped: 0, pending: 0 });
    expect(await traceRow(good.requestId)).toHaveLength(1);
    expect(await traceRow(future.requestId)).toEqual([]);
    const reasons = (await redis.xrange(deadLetterStream(stream), '-', '+')).map(
      ([, fields]) => fields[fields.indexOf('reason') + 1],
    );
    expect(reasons).toEqual([
      'not a valid trace event',
      'not a valid trace event',
      expect.stringMatching(/^arrival time .* is in the future$/),
    ]);
    expect(await redis.hgetall(`${stream}:stats`)).toEqual({
      worker_dropped: '0',
      worker_dead_lettered: '3',
    });
    expect(await redis.xlen(stream)).toBe(0);
  });

  it('a trace older than retention (after a long outage) is dropped, not written or dead-lettered', async () => {
    const team = testUuid();
    const { stream, c, publish } = await setup();
    const old = event(team, { atMs: Date.now() - 31 * 86_400_000 });
    await publish(old);

    expect(await c.readNew()).toEqual({ written: 0, deadLettered: 0, dropped: 1, pending: 0 });
    expect(await traceRow(old.requestId)).toEqual([]);
    expect(await redis.xlen(stream)).toBe(0);
    expect(await redis.exists(deadLetterStream(stream))).toBe(0);
    expect(await redis.hget(`${stream}:stats`, 'worker_dropped')).toBe('1');
  });

  it('the database is down: nothing is acknowledged; the batch is retried later, once', async () => {
    const team = testUuid();
    let down = true;
    const { stream, c, publish } = await setup({
      claimIdleMs: 0,
      runInTransaction: (fn) => {
        if (down) return Promise.reject(new Error('Connection terminated unexpectedly'));
        return realTransactions(fn);
      },
    });
    const e = event(team);
    await publish(e);

    expect(await c.readNew()).toEqual({ written: 0, deadLettered: 0, dropped: 0, pending: 1 });
    expect(await traceRow(e.requestId)).toEqual([]);
    expect(await pendingCount(stream)).toBe(1);

    down = false;
    expect(await c.claimStale()).toEqual({ written: 1, deadLettered: 0, dropped: 0, pending: 0 });
    expect(await traceRow(e.requestId)).toHaveLength(1);
    expect((await rollups(team))[0]).toMatchObject({ requests: 1 });
  });

  it('a client-supplied NUL character cannot make a trace unstorable', async () => {
    const team = testUuid();
    const { c, publish } = await setup();
    const e = event(team, { requestedModel: 'gpt\u0000-4' });
    await publish(e);

    expect((await c.readNew()).written).toBe(1);
    expect((await traceRow(e.requestId))[0]).toMatchObject({ requested_model: 'gpt\uFFFD-4' });
  });

  it('a decoder that throws dead-letters that entry instead of failing every round', async () => {
    const stream = `traces:test-${randomUUID()}`;
    streams.push(stream);
    const written: string[] = [];
    const consumer = new StreamConsumer<string>(
      {
        redis,
        blockingRedis,
        logger: silent,
        stream,
        group: 'test-group',
        consumer: 'w',
        batchSize: 10,
        blockMs: 50,
        claimIdleMs: 60_000,
      },
      {
        name: 'test writer',
        decode(fields) {
          if (fields[1] === 'boom') throw new Error('unexpected shape');
          return { item: fields[1]! };
        },
        write: (items) => {
          written.push(...items);
          return Promise.resolve();
        },
      },
    );
    await consumer.ensureGroup();
    await redis.xadd(stream, '*', 'e', 'boom');
    await redis.xadd(stream, '*', 'e', 'fine');

    expect(await consumer.readNew()).toEqual({
      written: 1,
      deadLettered: 1,
      dropped: 0,
      pending: 0,
    });
    expect(written).toEqual(['fine']);
    const [[, fields]] = (await redis.xrange(deadLetterStream(stream), '-', '+')) as [
      [string, string[]],
    ];
    expect(fields[fields.indexOf('reason') + 1]).toBe('could not decode: Error: unexpected shape');
  });

  it(
    'maintenance: partitions ahead, old days dropped, old rollups deleted (1999, rolled back)',
    { timeout: DDL_TEST_TIMEOUT_MS },
    async () => {
      const client: PgClient = await pool.connect();
      try {
        await client.query('BEGIN');
        await lockTraceTables(client); // creates and drops partitions: see lockTraceTables
        const now = Date.parse('1999-06-15T12:00:00Z');
        const team = testUuid();
        // A day past the 30-day retention, and two rollup rows around the 90-day cutoff.
        await client.query(`SELECT obs.ensure_day_partitions('1999-05-10')`);
        for (const minute of ['1999-03-16T00:00:00Z', '1999-03-18T00:00:00Z']) {
          await client.query(
            `INSERT INTO obs.metrics_rollup_1m VALUES ($1, $2, 'p', 'm', '', 1, 1, 0, 0, 0, 0, 0, 0, 0,
             0, 0, 0, 1, $3, $3, $3)`,
            [minute, team, emptyHistogram()],
          );
        }

        const maintenance = new TraceMaintenance({
          db: client,
          partitions: new TracePartitions(client),
          logger: silent,
          traceRetentionDays: 30,
          rollupRetentionDays: 90,
          now: () => now,
        });
        expect(await maintenance.runOnce()).toEqual({
          partitionsCreated: 9, // 3 tables x (15, 16, 17 June)
          partitionsDropped: 3, // 3 tables x 10 May
          rollupsDeleted: 1, // 16 March; 18 March is within 90 days
          cacheEntriesDeleted: 0, // nothing expires before 1999
        });
        const parts = await client.query<{ relname: string }>(
          `SELECT relname FROM pg_class WHERE relname ~ '^traces_1999' AND relkind = 'r' ORDER BY 1`,
        );
        expect(parts.rows.map((r) => r.relname)).toEqual([
          'traces_19990615',
          'traces_19990616',
          'traces_19990617',
        ]);
        const left = await client.query(
          `SELECT minute FROM obs.metrics_rollup_1m WHERE team_id = $1`,
          [team],
        );
        expect(left.rows).toEqual([{ minute: new Date('1999-03-18T00:00:00Z') }]);

        // Run again: nothing left to do.
        expect(await maintenance.runOnce()).toEqual({
          partitionsCreated: 0,
          partitionsDropped: 0,
          rollupsDeleted: 0,
          cacheEntriesDeleted: 0,
        });
      } finally {
        await client.query('ROLLBACK');
        client.release();
      }
    },
  );
});
