import { parseTraceEvent, type TraceEvent } from '@tomato/core';
import { createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { randomUUID } from 'node:crypto';
import { Writable } from 'node:stream';
import { once } from 'node:events';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RedisTracePublisher } from '../../apps/backend/gateway/src/tracing/trace-publisher';
import { hasInfra, integrationEnv } from './infra';

const silent = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

const event = (i: number): TraceEvent => ({
  v: 1,
  requestId: `test-${randomUUID()}-${i}`,
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: '00f067aa0ba902b7',
  atMs: 1_766_400_000_000,
  status: 'success',
  httpStatus: 200,
  stream: false,
  fallback: false,
  attempts: [],
  skipped: [],
  latencyMs: 5,
  timings: {},
});

describe.skipIf(!hasInfra)('trace publisher (real Redis)', () => {
  // The gateway's own client mode: fails fast instead of queueing.
  const redis = createRedis({
    url: integrationEnv.redisUrl ?? '',
    name: 'it-traces',
    failFast: true,
  });
  const stream = `traces:test-${randomUUID()}`; // this suite's own stream, deleted afterwards
  // A fail-fast client refuses commands until connected; the gateway waits
  // for Redis at startup (readiness), so the tests do too.
  beforeAll(async () => {
    if (redis.status !== 'ready') await once(redis, 'ready');
  });
  afterAll(async () => {
    await redis.del(stream);
    await redis.quit();
  });

  it('one entry per trace, field e = the event JSON the worker parses', async () => {
    const publisher = new RedisTracePublisher(redis, { logger: silent, stream });
    const e = event(1);
    publisher.publish(e);
    await publisher.close();
    for (let i = 0; i < 50 && (await redis.xlen(stream)) === 0; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const [[, fields]] = (await redis.xrange(stream, '-', '+')) as [[string, string[]]];
    expect(fields[0]).toBe('e');
    expect(parseTraceEvent(fields[1]!)).toEqual(e);
  });

  it('the stream is capped (MAXLEN ~): traces are trimmed, they never pile up', async () => {
    const capped = `${stream}:capped`;
    const publisher = new RedisTracePublisher(redis, {
      logger: silent,
      stream: capped,
      maxLen: 10,
    });
    for (let i = 0; i < 500; i++) publisher.publish(event(i));
    for (let i = 0; i < 100 && publisher.stats().published < 500; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await publisher.close();
    // Approximate trimming removes whole internal nodes (100 entries by default).
    expect(await redis.xlen(capped)).toBeLessThan(250);
    await redis.del(capped);
  });

  it('Redis unreachable (fail-fast client): publish returns at once and buffers', async () => {
    const unreachable = createRedis({
      url: 'redis://127.0.0.1:1',
      name: 'it-down',
      failFast: true,
    });
    unreachable.on('error', () => undefined);
    const publisher = new RedisTracePublisher(unreachable, { logger: silent, stream });
    const started = performance.now();
    publisher.publish(event(1));
    publisher.publish(event(2));
    // publish() returns void, so it cannot await Redis; this guards against it
    // blocking. 50 ms leaves room for a busy machine running the suite in parallel.
    expect(performance.now() - started).toBeLessThan(50);
    for (let i = 0; i < 100 && publisher.stats().buffered < 2; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(publisher.stats()).toMatchObject({ buffered: 2, published: 0, dropped: 0 });
    await publisher.close();
    unreachable.disconnect();
  });
});
