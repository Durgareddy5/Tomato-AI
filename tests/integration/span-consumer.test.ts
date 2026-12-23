import { encodeSpanEvent, SPAN_EVENT_FIELD, type SpanEvent } from '@tomato/core';
import { createPgPool, createRedis, withTransaction } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomBytes, randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { afterAll, describe, expect, it } from 'vitest';
import { SpanConsumer } from '../../apps/backend/trace-worker/src/modules/spans/span-consumer';
import { writeSpanBatch } from '../../apps/backend/trace-worker/src/modules/spans/span-store';
import { deadLetterStream } from '../../apps/backend/trace-worker/src/modules/stream/stream-consumer';
import { TracePartitions } from '../../apps/backend/trace-worker/src/modules/traces/trace-partitions';
import { hasInfra, integrationEnv } from './infra';

/**
 * The span writer end to end (§12.5): `spans` stream entries ->
 * obs.trace_spans, on real Redis and Postgres. Each test uses a stream and
 * trace ids of its own; afterAll deletes exactly those rows and keys.
 */
describe.skipIf(!hasInfra)('span consumer (real Redis + Postgres)', () => {
  const redis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-spans' });
  const blockingRedis = createRedis({ url: integrationEnv.redisUrl ?? '', name: 'it-spans-b' });
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-span-consumer',
  });
  const silent = createLogger({
    service: 'it',
    level: 'silent',
    destination: new Writable({ write: (_c, _e, cb) => cb() }),
  });
  const streams: string[] = [];
  const traceIds: string[] = [];

  afterAll(async () => {
    if (traceIds.length > 0) {
      await pool.query(`DELETE FROM obs.trace_spans WHERE trace_id = ANY($1)`, [traceIds]);
    }
    await pool.end();
    const keys = [
      ...streams,
      ...streams.map(deadLetterStream),
      ...streams.map((s) => `${s}:stats`),
    ];
    if (keys.length > 0) await redis.del(...keys);
    await Promise.all([redis.quit(), blockingRedis.quit()]);
  });

  const newTrace = () => {
    const id = randomBytes(16).toString('hex');
    traceIds.push(id);
    return id;
  };
  const span = (traceId: string, over: Partial<SpanEvent> = {}): SpanEvent => ({
    v: 1,
    traceId,
    spanId: randomBytes(8).toString('hex'),
    sessionId: `conv-${randomUUID()}`,
    atMs: Date.now(),
    name: 'tool.check_refund_eligibility',
    kind: 'tool',
    status: 'ok',
    durationMs: 4.25,
    attrs: { 'tool.decision': 'executed', eligible: true },
    ...over,
  });

  async function setup(now?: () => number) {
    const stream = `spans:test-${randomUUID()}`;
    streams.push(stream);
    const consumer = new SpanConsumer({
      redis,
      blockingRedis,
      runInTransaction: (fn) => withTransaction(pool, fn),
      partitions: new TracePartitions(pool),
      logger: silent,
      stream,
      consumer: 'worker-1',
      batchSize: 100,
      blockMs: 50,
      claimIdleMs: 60_000,
      retentionDays: 30,
      statsKey: `${stream}:stats`,
      ...(now && { now }),
    });
    await consumer.ensureGroup();
    const publish = (raw: string) => redis.xadd(stream, '*', SPAN_EVENT_FIELD, raw);
    return { stream, consumer, publish };
  }

  const rowsOf = async (traceId: string) =>
    (
      await pool.query<{
        span_id: string;
        parent_span_id: string | null;
        name: string;
        kind: string;
        status: string;
        duration_ms: number;
        session_id: string | null;
        attrs: Record<string, unknown>;
      }>(
        `SELECT span_id, parent_span_id, name, kind, status, duration_ms, session_id, attrs
           FROM obs.trace_spans WHERE trace_id = $1 ORDER BY created_at, span_id`,
        [traceId],
      )
    ).rows;

  it('writes spans with their parent, session and attributes', async () => {
    const { consumer, publish } = await setup();
    const trace = newTrace();
    const turn = span(trace, { name: 'agent.turn', kind: 'agent', attrs: { steps: 3 } });
    const tool = span(trace, { parentSpanId: turn.spanId, sessionId: turn.sessionId! });
    await publish(encodeSpanEvent(turn));
    await publish(encodeSpanEvent(tool));

    expect(await consumer.readNew()).toMatchObject({ written: 2, deadLettered: 0 });
    const rows = await rowsOf(trace);
    expect(rows).toHaveLength(2);
    const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
    expect(byName['agent.turn']).toMatchObject({ kind: 'agent', parent_span_id: null });
    expect(byName['tool.check_refund_eligibility']).toMatchObject({
      kind: 'tool',
      status: 'ok',
      duration_ms: 4.25,
      parent_span_id: turn.spanId,
      session_id: turn.sessionId,
      attrs: { 'tool.decision': 'executed', eligible: true },
    });
  });

  it('is idempotent: a redelivered span (or the same span twice in a batch) is stored once', async () => {
    const trace = newTrace();
    const s = span(trace);
    const first = await withTransaction(pool, (db) => writeSpanBatch(db, [s, s]));
    const again = await withTransaction(pool, (db) => writeSpanBatch(db, [s]));
    expect(first).toEqual({ inserted: 1, duplicates: 1 });
    expect(again).toEqual({ inserted: 0, duplicates: 1 });
    expect(await rowsOf(trace)).toHaveLength(1);
  });

  it('dead-letters invalid entries and drops spans older than retention', async () => {
    const { stream, consumer, publish } = await setup();
    const trace = newTrace();
    await publish('{"v":1,"not":"a span"}');
    await publish(encodeSpanEvent(span(trace, { atMs: Date.now() - 40 * 86_400_000 })));
    await publish(encodeSpanEvent(span(trace)));

    expect(await consumer.readNew()).toMatchObject({ written: 1, deadLettered: 1, dropped: 1 });
    expect(await redis.xlen(deadLetterStream(stream))).toBe(1);
    expect(await redis.hgetall(`${stream}:stats`)).toEqual({
      worker_dropped: '1',
      worker_dead_lettered: '1',
    });
    expect(await rowsOf(trace)).toHaveLength(1);
  });
});
