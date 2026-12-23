import { TRACE_STATS_FIELDS, TRACE_STATS_KEY, TRACE_STREAM, USAGE_STREAM } from '@tomato/core';
import type { Queryable, Redis } from '@tomato/db';

/** Data older than this in a stream turns the status to `delayed` (the dashboard's banner). */
export const DELAYED_AFTER_MS = 30_000;

export interface PipelineHealthOptions {
  redis: Redis;
  db: Queryable;
  /** Defaults: the real streams. Tests use their own. */
  traceStream?: string;
  usageStream?: string;
  statsKey?: string;
  /** Redis is asked with this deadline: a dead Redis must not hang the dashboard. */
  timeoutMs?: number;
  now?: () => number;
}

export interface StreamHealth {
  stream: string;
  /** Entries not yet in Postgres (the workers delete each one after its commit). */
  length: number;
  /** Age of the oldest of them: how far behind Postgres is. null = nothing waiting. */
  oldest_age_ms: number | null;
  groups: Array<{
    name: string;
    consumers: number;
    pending: number;
    lag: number | null;
    last_delivered_id: string;
  }>;
  dead_letters: number;
}

/**
 * Health of the async pipeline (§10.6): gateway -> streams -> worker ->
 * Postgres, for the traces and the usage (money) streams.
 *
 * Delay is measured on the data itself: the worker deletes an entry once
 * it is committed, so the oldest entry still in a stream is the oldest one
 * not yet in Postgres, and its id is the time it was added. A stopped
 * worker shows as growing delay, whatever its consumer state says.
 */
export class PipelineHealth {
  private readonly traceStream: string;
  private readonly usageStream: string;
  private readonly statsKey: string;
  private readonly timeoutMs: number;
  private readonly now: () => number;

  constructor(private readonly o: PipelineHealthOptions) {
    this.traceStream = o.traceStream ?? TRACE_STREAM;
    this.usageStream = o.usageStream ?? USAGE_STREAM;
    this.statsKey = o.statsKey ?? TRACE_STATS_KEY;
    this.timeoutMs = o.timeoutMs ?? 1_000;
    this.now = o.now ?? Date.now;
  }

  async check() {
    const nowMs = this.now();
    const postgres = await this.o.db.query<{ last_trace_at: Date | null; recent: string }>(
      `SELECT (SELECT max(created_at) FROM obs.traces
                WHERE created_at > now() - interval '1 day') AS last_trace_at,
              (SELECT coalesce(sum(requests), 0) FROM obs.metrics_rollup_1m
                WHERE minute >= date_trunc('minute', now()) - interval '5 minutes'
                  AND minute < date_trunc('minute', now())) AS recent`,
    );
    const { last_trace_at: lastTraceAt, recent } = postgres.rows[0]!;
    const db = {
      last_trace_at: lastTraceAt?.toISOString() ?? null,
      // Requests traced in the last 5 complete minutes, per second.
      traces_per_second: Math.round((Number(recent) / 300) * 100) / 100,
    };

    let redis;
    try {
      redis = await withTimeout(this.readRedis(nowMs), this.timeoutMs);
    } catch {
      return { status: 'redis_unreachable' as const, data_delayed_ms: null, postgres: db };
    }
    const delayed = Math.max(redis.traces.oldest_age_ms ?? 0, redis.usage.oldest_age_ms ?? 0);
    return {
      status: delayed > DELAYED_AFTER_MS ? ('delayed' as const) : ('ok' as const),
      /** For the "data delayed by N s" banner: the older of the two streams. */
      data_delayed_ms: delayed,
      streams: { traces: redis.traces, usage: redis.usage },
      losses: redis.losses,
      postgres: db,
    };
  }

  private async readRedis(nowMs: number) {
    const [traces, usage, stats] = await Promise.all([
      this.stream(this.traceStream, nowMs),
      this.stream(this.usageStream, nowMs),
      this.o.redis.hgetall(this.statsKey),
    ]);
    const losses = Object.fromEntries(
      TRACE_STATS_FIELDS.map((field) => [field, Number(stats[field] ?? 0)]),
    ) as Record<(typeof TRACE_STATS_FIELDS)[number], number>;
    return { traces, usage, losses };
  }

  private async stream(stream: string, nowMs: number): Promise<StreamHealth> {
    const [length, oldest, groups, deadLetters] = await Promise.all([
      this.o.redis.xlen(stream),
      this.o.redis.xrange(stream, '-', '+', 'COUNT', 1),
      // XINFO GROUPS fails on a stream that does not exist yet: no groups.
      this.o.redis.xinfo('GROUPS', stream).catch(() => []) as Promise<unknown[]>,
      this.o.redis.xlen(`${stream}:dead`),
    ]);
    const oldestId = oldest[0]?.[0];
    return {
      stream,
      length,
      oldest_age_ms: oldestId ? Math.max(0, nowMs - Number(oldestId.split('-')[0])) : null,
      groups: groups.map((g) => {
        const info = flatToObject(g as unknown[]);
        return {
          name: String(info.name),
          consumers: Number(info.consumers),
          pending: Number(info.pending),
          // Redis reports lag as nil when it cannot tell (e.g. after deletions).
          lag: info.lag === null || info.lag === undefined ? null : Number(info.lag),
          last_delivered_id: String(info['last-delivered-id']),
        };
      }),
      dead_letters: deadLetters,
    };
  }
}

/** XINFO replies are flat [key, value, key, value, ...] lists. */
function flatToObject(flat: unknown[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i + 1 < flat.length; i += 2) out[String(flat[i])] = flat[i + 1];
  return out;
}

export function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
