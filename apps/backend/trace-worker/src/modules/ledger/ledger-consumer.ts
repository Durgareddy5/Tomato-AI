import { parseUsageEvent, USAGE_EVENT_FIELD, type UsageEvent } from '@tomato/core';
import { isPermanentDataError, writeUsageEvent, type Queryable, type Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';

/** Runs `fn` in ONE database transaction (commit on success, rollback on error). */
export type RunInTransaction = <T>(fn: (db: Queryable) => Promise<T>) => Promise<T>;

export const LEDGER_GROUP = 'ledger-writers';
/** Where entries that can never be written go, with the reason (inspected by hand). */
export const deadLetterStream = (stream: string) => `${stream}:dead`;

export interface LedgerConsumerOptions {
  /** For commands: claim, acknowledge, delete, dead-letter. */
  redis: Redis;
  /** A connection of its own for the blocking read (it would hold up other commands). */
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

type Entry = [id: string, fields: string[]];

export interface BatchResult {
  /** Entries written to Postgres and acknowledged. */
  written: number;
  /** Entries moved to the dead-letter stream and acknowledged. */
  deadLettered: number;
  /** Entries left pending (a transient failure): retried after claimIdleMs. */
  pending: number;
}

/**
 * The ledger writer (§7.2, §10.3): reads the `usage` stream as consumer
 * group `ledger-writers` and writes each event to Postgres.
 *
 * - One transaction per batch, acknowledged only AFTER the commit. A crash
 *   in between redelivers the batch, and the writes are idempotent, so
 *   delivery is at-least-once and the effect exactly-once.
 * - Acknowledged entries are deleted from the stream right away: the
 *   stream is "trimmed only after acknowledgement" (§13.7) and never grows
 *   with entries already in Postgres. (This group is the stream's only
 *   reader; a second group would need its own trimming rule.)
 * - Entries a crashed worker left pending are claimed after claimIdleMs.
 * - An entry that can never be written (not a valid event, or rejected by
 *   a constraint, e.g. an unknown price) goes to `<stream>:dead` with the
 *   reason, so one bad entry cannot block the stream. A transient error
 *   (database down) leaves the batch pending, to be retried.
 */
export class LedgerConsumer {
  private readonly group: string;

  constructor(private readonly o: LedgerConsumerOptions) {
    this.group = o.group ?? LEDGER_GROUP;
  }

  /** Creates the group (and the stream) if needed, reading from the very first entry. */
  async ensureGroup(): Promise<void> {
    try {
      await this.o.redis.xgroup('CREATE', this.o.stream, this.group, '0', 'MKSTREAM');
    } catch (error) {
      if (!String(error).includes('BUSYGROUP')) throw error;
    }
  }

  /** Takes over entries idle for claimIdleMs (a crashed worker's, or failed writes). */
  async claimStale(): Promise<BatchResult> {
    const [, entries, deleted] = (await this.o.redis.xautoclaim(
      this.o.stream,
      this.group,
      this.o.consumer,
      this.o.claimIdleMs,
      '0-0',
      'COUNT',
      this.o.batchSize,
    )) as [string, Array<Entry | null>, string[]?];
    // Ids whose entries were deleted while pending: nothing left to write.
    if (deleted && deleted.length > 0)
      await this.o.redis.xack(this.o.stream, this.group, ...deleted);
    return this.process(entries.filter((e): e is Entry => e !== null));
  }

  /** Reads new entries (waiting up to blockMs) and writes them. */
  async readNew(): Promise<BatchResult> {
    const reply = (await this.o.blockingRedis.xreadgroup(
      'GROUP',
      this.group,
      this.o.consumer,
      'COUNT',
      this.o.batchSize,
      'BLOCK',
      this.o.blockMs,
      'STREAMS',
      this.o.stream,
      '>',
    )) as Array<[string, Entry[]]> | null;
    return this.process(reply?.[0]?.[1] ?? []);
  }

  /** The main loop: until `signal` aborts. A failed round is logged and retried after a pause. */
  async run(signal: AbortSignal, claimEveryMs = 30_000): Promise<void> {
    await this.ensureGroup();
    let lastClaim = -Infinity;
    while (!signal.aborted) {
      try {
        if (Date.now() - lastClaim >= claimEveryMs) {
          lastClaim = Date.now();
          await this.claimStale();
        }
        await this.readNew();
      } catch (error) {
        this.o.logger.error({ err: error }, 'ledger writer: round failed, retrying in 1 s');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  private async process(entries: Entry[]): Promise<BatchResult> {
    const result: BatchResult = { written: 0, deadLettered: 0, pending: 0 };
    if (entries.length === 0) return result;

    const valid: Array<{ id: string; event: UsageEvent }> = [];
    for (const [id, fields] of entries) {
      const raw = fieldOf(fields, USAGE_EVENT_FIELD);
      const event = raw === undefined ? undefined : parseUsageEvent(raw);
      if (event) valid.push({ id, event });
      else {
        await this.deadLetter(id, fields, 'not a valid usage event');
        result.deadLettered += 1;
      }
    }
    if (valid.length === 0) return result;

    try {
      await this.o.runInTransaction(async (db) => {
        for (const { event } of valid) await writeUsageEvent(db, event);
      });
      await this.acknowledge(valid.map((v) => v.id));
      result.written += valid.length;
      return result;
    } catch (error) {
      if (!isPermanentDataError(error)) {
        this.o.logger.error(
          { err: error, entries: valid.length },
          'ledger writer: write failed; entries stay pending and will be retried',
        );
        result.pending += valid.length;
        return result;
      }
    }

    // One entry in the batch is bad: write them one by one to find it.
    for (let i = 0; i < valid.length; i++) {
      const { id, event } = valid[i]!;
      try {
        await this.o.runInTransaction((db) => writeUsageEvent(db, event));
        await this.acknowledge([id]);
        result.written += 1;
      } catch (error) {
        if (isPermanentDataError(error)) {
          await this.deadLetter(id, entries.find(([eid]) => eid === id)![1], String(error));
          result.deadLettered += 1;
        } else {
          this.o.logger.error({ err: error }, 'ledger writer: write failed; will retry');
          result.pending += valid.length - i;
          break;
        }
      }
    }
    return result;
  }

  private async acknowledge(ids: string[]) {
    await execOrThrow(
      this.o.redis
        .multi()
        .xack(this.o.stream, this.group, ...ids)
        .xdel(this.o.stream, ...ids),
    );
  }

  /** Copies the entry to the dead-letter stream and removes it from the main one, atomically. */
  private async deadLetter(id: string, fields: string[], reason: string) {
    this.o.logger.error({ entryId: id, reason }, 'ledger writer: entry moved to the dead letters');
    await execOrThrow(
      this.o.redis
        .multi()
        .xadd(deadLetterStream(this.o.stream), '*', ...fields, 'source_id', id, 'reason', reason)
        .xack(this.o.stream, this.group, id)
        .xdel(this.o.stream, id),
    );
  }
}

/**
 * Runs a MULTI. ioredis reports a failed command inside it in the result
 * list instead of throwing, so look: a failed XACK must not pass silently.
 */
async function execOrThrow(multi: ReturnType<Redis['multi']>): Promise<void> {
  const results = await multi.exec();
  if (!results) throw new Error('Redis transaction was discarded');
  const failed = results.find(([error]) => error);
  if (failed) throw failed[0];
}

/** The value of `name` in a stream entry's flat [field, value, ...] list. */
function fieldOf(fields: string[], name: string): string | undefined {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return undefined;
}
