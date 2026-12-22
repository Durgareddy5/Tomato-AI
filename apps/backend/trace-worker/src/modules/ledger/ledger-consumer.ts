import { parseUsageEvent, USAGE_EVENT_FIELD, type UsageEvent } from '@tomato/core';
import { writeUsageEvent, type Queryable, type Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import { fieldOf, StreamConsumer } from '../stream/stream-consumer';

export { deadLetterStream, type BatchResult } from '../stream/stream-consumer';

/** Runs `fn` in ONE database transaction (commit on success, rollback on error). */
export type RunInTransaction = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

export const LEDGER_GROUP = 'ledger-writers';

export interface LedgerConsumerOptions {
  redis: Redis;
  blockingRedis: Redis;
  runInTransaction: RunInTransaction;
  logger: Logger;
  stream: string;
  consumer: string;
  group?: string;
  batchSize: number;
  blockMs: number;
  claimIdleMs: number;
}

/**
 * The ledger writer (§7.2, §10.3): reads the `usage` stream as consumer
 * group `ledger-writers` and writes each event to Postgres, through the
 * shared StreamConsumer (one transaction per batch, XACK + XDEL after the
 * commit, XAUTOCLAIM, dead letters; see stream-consumer.ts).
 *
 * Money: nothing is ever dropped, and the dead letters are never trimmed.
 * An entry that can never be written (not a valid event, or rejected by a
 * constraint, e.g. an unknown price) goes to `usage:dead` with the reason;
 * a transient error (database down) leaves the batch pending, to be retried.
 */
export class LedgerConsumer extends StreamConsumer<UsageEvent> {
  constructor(o: LedgerConsumerOptions) {
    super(
      { ...o, group: o.group ?? LEDGER_GROUP },
      {
        name: 'ledger writer',
        decode(fields) {
          const raw = fieldOf(fields, USAGE_EVENT_FIELD);
          const event = raw === undefined ? undefined : parseUsageEvent(raw);
          return event ? { item: event } : { dead: 'not a valid usage event' };
        },
        write: (events) =>
          o.runInTransaction(async (db) => {
            for (const event of events) await writeUsageEvent(db, event);
          }),
      },
    );
  }
}
