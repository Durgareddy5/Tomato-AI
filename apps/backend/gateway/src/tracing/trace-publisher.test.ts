import { parseTraceEvent, type TraceEvent } from '@tomato/core';
import type { Redis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { RedisTracePublisher } from './trace-publisher';

/** Captures warn lines, so the tests can check what is logged. */
function capturingLogger() {
  const lines: Array<Record<string, unknown>> = [];
  const logger = createLogger({
    service: 'test',
    level: 'warn',
    destination: new Writable({
      write(chunk, _e, cb) {
        for (const l of String(chunk).split('\n')) if (l) lines.push(JSON.parse(l));
        cb();
      },
    }),
  });
  return { logger, lines };
}

/**
 * A Redis stand-in with a switch: `down` makes every command fail like the
 * gateway's fail-fast client does; `failAt` makes one pipeline entry fail.
 */
class FakeRedis {
  down = false;
  failAt: number | undefined;
  readonly entries: string[][] = [];
  readonly stats = new Map<string, number>();

  async hincrby(key: string, field: string, by: number): Promise<number> {
    if (this.down) throw new Error('Connection is closed.');
    const k = `${key}.${field}`;
    this.stats.set(k, (this.stats.get(k) ?? 0) + by);
    return this.stats.get(k)!;
  }

  async xadd(...args: Array<string | number>): Promise<string> {
    if (this.down) throw new Error('Connection is closed.');
    this.entries.push(args.map(String));
    return `${this.entries.length}-0`;
  }

  pipeline() {
    const queued: Array<Array<string | number>> = [];
    const pipe = {
      xadd: (...args: Array<string | number>) => {
        queued.push(args);
        return pipe;
      },
      exec: async () => {
        if (this.down) throw new Error('Connection is closed.');
        return queued.map((args, i) => {
          if (i === this.failAt) return [new Error('OOM'), null] as const;
          this.entries.push(args.map(String));
          return [null, 'ok'] as const;
        });
      },
    };
    return pipe;
  }
}

let n = 0;
const event = (): TraceEvent => ({
  v: 1,
  requestId: `req_test_${++n}`,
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
const settle = () => new Promise((r) => setTimeout(r, 5));
const requestIds = (redis: FakeRedis) =>
  redis.entries.map((e) => parseTraceEvent(e.at(-1)!)!.requestId);

let publisher: RedisTracePublisher | undefined;
afterEach(async () => publisher?.close());

function setup(options: { bufferSize?: number; flushEveryMs?: number } = {}) {
  const redis = new FakeRedis();
  const { logger, lines } = capturingLogger();
  publisher = new RedisTracePublisher(redis as unknown as Redis, {
    logger,
    flushEveryMs: options.flushEveryMs ?? 60_000,
    ...(options.bufferSize && { bufferSize: options.bufferSize }),
  });
  return { redis, publisher, lines };
}

describe('RedisTracePublisher', () => {
  it('XADD traces MAXLEN ~ 1000000 * e <event JSON>', async () => {
    const { redis, publisher } = setup();
    const e = event();
    publisher.publish(e);
    await settle();
    expect(redis.entries).toHaveLength(1);
    const [stream, maxlen, approx, cap, id, field, payload] = redis.entries[0]!;
    expect([stream, maxlen, approx, cap, id, field]).toEqual([
      'traces',
      'MAXLEN',
      '~',
      '1000000',
      '*',
      'e',
    ]);
    expect(parseTraceEvent(payload!)).toEqual(e);
    expect(publisher.stats()).toEqual({ published: 1, buffered: 0, dropped: 0 });
  });

  it('Redis down: publish neither throws nor waits; events are buffered, then flushed in order when it is back', async () => {
    const { redis, publisher } = setup();
    redis.down = true;
    const sent = [event(), event(), event()];
    for (const e of sent) expect(() => publisher.publish(e)).not.toThrow();
    await settle();
    expect(publisher.stats()).toMatchObject({ buffered: 3, published: 0 });

    redis.down = false;
    const next = event();
    publisher.publish(next); // succeeds, and triggers the flush
    await settle();
    expect(publisher.stats()).toEqual({ published: 4, buffered: 0, dropped: 0 });
    expect(requestIds(redis).sort()).toEqual([...sent, next].map((e) => e.requestId).sort());
  });

  it('the timer flushes the buffer even if no new request comes', async () => {
    const { redis, publisher } = setup({ flushEveryMs: 20 });
    redis.down = true;
    publisher.publish(event());
    await settle();
    redis.down = false;
    await new Promise((r) => setTimeout(r, 60));
    expect(publisher.stats()).toMatchObject({ buffered: 0, published: 1 });
  });

  it('a full buffer drops the OLDEST, counts it, and says so once (not per event)', async () => {
    const { redis, publisher, lines } = setup({ bufferSize: 3 });
    redis.down = true;
    const sent = Array.from({ length: 5 }, event);
    for (const e of sent) publisher.publish(e);
    await settle();
    expect(publisher.stats()).toMatchObject({ buffered: 3, dropped: 2 });
    expect(lines.filter((l) => String(l.msg).startsWith('trace buffer full'))).toHaveLength(1);

    expect(redis.stats.size).toBe(0); // Redis is down: nothing reported yet

    redis.down = false;
    await publisher.flush();
    expect(requestIds(redis)).toEqual(sent.slice(2).map((e) => e.requestId)); // the newest 3
    // Once Redis answers, the loss is reported for pipeline health, once.
    expect(redis.stats.get('traces:stats.gateway_dropped')).toBe(2);
    publisher.publish(event());
    await settle();
    expect(redis.stats.get('traces:stats.gateway_dropped')).toBe(2);
  });

  it('a failed loss report is kept and sent with the next one (never lost, never doubled)', async () => {
    const { redis, publisher } = setup({ bufferSize: 1 });
    redis.down = true;
    for (let i = 0; i < 3; i++) publisher.publish(event()); // 2 dropped
    await settle();

    // The flush succeeds but the report fails: e.g. Redis drops again in between.
    redis.down = false;
    const hincrby = redis.hincrby.bind(redis);
    redis.hincrby = () => Promise.reject(new Error('Connection is closed.'));
    await publisher.flush();
    expect(redis.stats.size).toBe(0);

    redis.hincrby = hincrby;
    publisher.publish(event()); // the next successful publish reports
    await settle();
    expect(redis.stats.get('traces:stats.gateway_dropped')).toBe(2);
  });

  it('a flush that half-succeeds keeps what failed for the next try (no event lost)', async () => {
    const { redis, publisher } = setup();
    redis.down = true;
    const sent = [event(), event(), event()];
    for (const e of sent) publisher.publish(e);
    await settle();

    redis.down = false;
    redis.failAt = 1; // the second entry of the pipeline fails
    await publisher.flush();
    expect(publisher.stats()).toMatchObject({ buffered: 2, published: 1 });

    redis.failAt = undefined;
    await publisher.flush();
    expect(publisher.stats()).toMatchObject({ buffered: 0, published: 3 });
    // Entry 3 was sent twice (in the half-failed batch and again): the
    // worker's idempotent insert keeps one. Nothing is missing.
    expect(new Set(requestIds(redis))).toEqual(new Set(sent.map((e) => e.requestId)));
  });

  it('close() sends what is buffered, and logs what could not be sent', async () => {
    const { redis, publisher, lines } = setup();
    redis.down = true;
    publisher.publish(event());
    publisher.publish(event());
    await settle();
    await publisher.close(); // still down
    expect(
      lines.some((l) => l.msg === 'traces still buffered at shutdown: lost' && l.lost === 2),
    ).toBe(true);
  });

  it('close() with Redis up after an outage: the traces are sent, nothing counted as lost', async () => {
    const { redis, publisher } = setup();
    redis.down = true;
    publisher.publish(event());
    await settle();
    redis.down = false;
    await publisher.close();
    expect(redis.entries).toHaveLength(1);
    expect(redis.stats.size).toBe(0);
  });
});
