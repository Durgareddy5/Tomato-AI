import { parseTraceEvent, TRACE_EVENT_FIELD, TRACE_STATS_KEY, type TraceEvent } from '@tomato/core';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { RunInTransaction } from '../ledger/ledger-consumer';
import { fieldOf, StreamConsumer } from '../stream/stream-consumer';
import type { TracePartitions } from './trace-partitions';
import { placeOf, utcDay, withoutNul } from './trace-rows';
import { writeTraceBatch } from './trace-store';

export const TRACE_GROUP = 'trace-workers';
/**
 * Trace dead letters are capped (MAXLEN ~): unlike money, a trace may be
 * lost, and a bug producing bad events must not fill Redis.
 */
export const TRACE_DEAD_LETTER_MAX_LEN = 10_000;

export interface TraceConsumerOptions {
  redis: Redis;
  blockingRedis: Redis;
  runInTransaction: RunInTransaction;
  partitions: TracePartitions;
  logger: Logger;
  stream: string;
  consumer: string;
  group?: string;
  batchSize: number;
  blockMs: number;
  claimIdleMs: number;
  /** Traces older than this many days are not stored (their partitions are dropped). */
  retentionDays: number;
  /** Where drops and dead letters are counted (default traces:stats). */
  statsKey?: string;
  now?: () => number;
}

/**
 * The trace writer (§10.3): reads the `traces` stream as consumer group
 * `trace-workers` into obs.traces, obs.trace_attempts and the per-minute
 * rollups, through the shared StreamConsumer (one transaction per batch,
 * XACK + XDEL after the commit, XAUTOCLAIM, dead letters).
 *
 * Per entry:
 * - not a valid trace event: dead letter;
 * - arrived before the retention window (e.g. after a long outage): dropped
 *   and counted, as its day's partition is gone;
 * - arrived more than two days in the future (a broken clock): dead letter;
 * - otherwise written, after its day's partitions are ensured.
 */
export class TraceConsumer extends StreamConsumer<TraceEvent> {
  constructor(o: TraceConsumerOptions) {
    const now = o.now ?? Date.now;
    super(
      {
        ...o,
        group: o.group ?? TRACE_GROUP,
        deadLetterMaxLen: TRACE_DEAD_LETTER_MAX_LEN,
        statsKey: o.statsKey ?? TRACE_STATS_KEY,
      },
      {
        name: 'trace writer',
        decode(fields) {
          const raw = fieldOf(fields, TRACE_EVENT_FIELD);
          const event = raw === undefined ? undefined : parseTraceEvent(raw);
          if (!event) return { dead: 'not a valid trace event' };
          switch (placeOf(event.atMs, now(), o.retentionDays)) {
            case 'expired':
              return { drop: 'older than retention' };
            case 'future':
              return {
                dead: `arrival time ${new Date(event.atMs).toISOString()} is in the future`,
              };
            case 'store':
              return { item: withoutNul(event) };
          }
        },
        async write(events) {
          await o.partitions.ensure(events.map((e) => utcDay(e.atMs)));
          await o.runInTransaction((db) => writeTraceBatch(db, events));
        },
      },
    );
  }
}
