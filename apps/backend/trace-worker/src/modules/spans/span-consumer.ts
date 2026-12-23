import { parseSpanEvent, SPAN_EVENT_FIELD, type SpanEvent } from '@tomato/core';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { RunInTransaction } from '../ledger/ledger-consumer';
import { fieldOf, StreamConsumer } from '../stream/stream-consumer';
import type { TracePartitions } from '../traces/trace-partitions';
import { placeOf, utcDay, withoutNul } from '../traces/trace-rows';
import { writeSpanBatch } from './span-store';

export const SPAN_GROUP = 'span-writers';
/** Span drops and dead letters, counted apart from the gateway's traces (traces:stats). */
export const SPAN_STATS_KEY = 'spans:stats';
/** Capped, like trace dead letters: a span may be lost, Redis must not fill up. */
export const SPAN_DEAD_LETTER_MAX_LEN = 10_000;

export interface SpanConsumerOptions {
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
  /** The traces' retention: spans live in the same daily partitions. */
  retentionDays: number;
  statsKey?: string;
  now?: () => number;
}

/**
 * The span writer (§12.5): the `spans` stream (application spans, e.g. the
 * refund agent's turns and tool calls) into obs.trace_spans, through the
 * shared StreamConsumer. Same rules as the trace writer: invalid entries
 * and spans from the future are dead letters, spans older than retention
 * are dropped, the rest is written after its day's partitions are ensured.
 */
export class SpanConsumer extends StreamConsumer<SpanEvent> {
  constructor(o: SpanConsumerOptions) {
    const now = o.now ?? Date.now;
    super(
      {
        ...o,
        group: o.group ?? SPAN_GROUP,
        deadLetterMaxLen: SPAN_DEAD_LETTER_MAX_LEN,
        statsKey: o.statsKey ?? SPAN_STATS_KEY,
      },
      {
        name: 'span writer',
        decode(fields) {
          const raw = fieldOf(fields, SPAN_EVENT_FIELD);
          const event = raw === undefined ? undefined : parseSpanEvent(raw);
          if (!event) return { dead: 'not a valid span event' };
          switch (placeOf(event.atMs, now(), o.retentionDays)) {
            case 'expired':
              return { drop: 'older than retention' };
            case 'future':
              return {
                dead: `start time ${new Date(event.atMs).toISOString()} is in the future`,
              };
            case 'store':
              return { item: withoutNul(event) };
          }
        },
        async write(events) {
          await o.partitions.ensure(events.map((e) => utcDay(e.atMs)));
          await o.runInTransaction((db) => writeSpanBatch(db, events));
        },
      },
    );
  }
}
