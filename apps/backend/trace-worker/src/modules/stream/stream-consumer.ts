import { isPermanentDataError, type Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';

/** Where entries that can never be written go, with the reason (inspected by hand). */
export const deadLetterStream = (stream: string) => `${stream}:dead`;

export type StreamEntry = [id: string, fields: string[]];

/**
 * What one stream entry turned out to be:
 * - `item`: to be written;
 * - `drop`: deliberately not written (e.g. a trace older than retention):
 *   acknowledged and deleted, no dead letter;
 * - `dead`: can never be written: moved to the dead letters with the reason.
 */
export type Decoded<T> = { item: T } | { drop: string } | { dead: string };

/** What a consumer does with its stream: decode an entry, write a batch. */
export interface StreamHandler<T> {
  /** For log messages, e.g. 'ledger writer'. */
  name: string;
  decode(fields: string[]): Decoded<T>;
  /**
   * Writes the items, all or nothing (one transaction). Must be idempotent:
   * a batch is redelivered if the worker dies between commit and XACK.
   * A permanent data error (SQLSTATE class 22/23) makes the consumer retry
   * the items one by one, to find the bad one; any other error leaves the
   * batch pending, to be retried.
   */
  write(items: T[]): Promise<void>;
}

export interface StreamConsumerOptions {
  /** For commands: claim, acknowledge, delete, dead-letter. */
  redis: Redis;
  /** A connection of its own for the blocking read (it would hold up other commands). */
  blockingRedis: Redis;
  logger: Logger;
  stream: string;
  group: string;
  consumer: string;
  batchSize: number;
  blockMs: number;
  claimIdleMs: number;
  /** Cap on the dead-letter stream (MAXLEN ~); omitted = keep every dead letter. */
  deadLetterMaxLen?: number;
  /**
   * A hash where dropped and dead-lettered entries are counted
   * (worker_dropped, worker_dead_lettered), for pipeline health (§10.6).
   */
  statsKey?: string;
}

export interface BatchResult {
  /** Entries written to Postgres and acknowledged. */
  written: number;
  /** Entries moved to the dead-letter stream and acknowledged. */
  deadLettered: number;
  /** Entries deliberately not written (Decoded `drop`) and acknowledged. */
  dropped: number;
  /** Entries left pending (a transient failure): retried after claimIdleMs. */
  pending: number;
}

/**
 * Reads a Redis stream as a consumer group and writes it to Postgres
 * (§7.2, §10.3). Shared by the ledger writer and the trace writer.
 *
 * - One transaction per batch, acknowledged only AFTER the commit. A crash
 *   in between redelivers the batch, and writes are idempotent, so delivery
 *   is at-least-once and the effect exactly-once.
 * - Acknowledged entries are deleted from the stream right away (XACK +
 *   XDEL in one MULTI): the stream never grows with entries already in
 *   Postgres. (The group must be the stream's only reader.)
 * - Entries a crashed worker left pending are claimed after claimIdleMs.
 * - An entry that can never be written goes to `<stream>:dead` with the
 *   reason, so one bad entry cannot block the stream.
 */
export class StreamConsumer<T> {
  constructor(
    protected readonly o: StreamConsumerOptions,
    private readonly handler: StreamHandler<T>,
  ) {}

  /** Creates the group (and the stream) if needed, reading from the very first entry. */
  async ensureGroup(): Promise<void> {
    try {
      await this.o.redis.xgroup('CREATE', this.o.stream, this.o.group, '0', 'MKSTREAM');
    } catch (error) {
      if (!String(error).includes('BUSYGROUP')) throw error;
    }
  }

  /** Takes over entries idle for claimIdleMs (a crashed worker's, or failed writes). */
  async claimStale(): Promise<BatchResult> {
    const [, entries, deleted] = (await this.o.redis.xautoclaim(
      this.o.stream,
      this.o.group,
      this.o.consumer,
      this.o.claimIdleMs,
      '0-0',
      'COUNT',
      this.o.batchSize,
    )) as [string, Array<StreamEntry | null>, string[]?];
    // Ids whose entries were deleted while pending: nothing left to write.
    if (deleted && deleted.length > 0)
      await this.o.redis.xack(this.o.stream, this.o.group, ...deleted);
    return this.process(entries.filter((e): e is StreamEntry => e !== null));
  }

  /** Reads new entries (waiting up to blockMs) and writes them. */
  async readNew(): Promise<BatchResult> {
    const reply = (await this.o.blockingRedis.xreadgroup(
      'GROUP',
      this.o.group,
      this.o.consumer,
      'COUNT',
      this.o.batchSize,
      'BLOCK',
      this.o.blockMs,
      'STREAMS',
      this.o.stream,
      '>',
    )) as Array<[string, StreamEntry[]]> | null;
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
        this.o.logger.error({ err: error }, `${this.handler.name}: round failed, retrying in 1 s`);
        await new Promise((resolve) => setTimeout(resolve, 1_000));
      }
    }
  }

  private async process(entries: StreamEntry[]): Promise<BatchResult> {
    const result = await this.writeEntries(entries);
    if (this.o.statsKey && result.dropped + result.deadLettered > 0) {
      // Best effort: a count must never fail a batch that is already written.
      await this.o.redis
        .multi()
        .hincrby(this.o.statsKey, 'worker_dropped', result.dropped)
        .hincrby(this.o.statsKey, 'worker_dead_lettered', result.deadLettered)
        .exec()
        .catch((error: unknown) =>
          this.o.logger.warn({ err: error }, `${this.handler.name}: could not update stats`),
        );
    }
    return result;
  }

  private async writeEntries(entries: StreamEntry[]): Promise<BatchResult> {
    const result: BatchResult = { written: 0, deadLettered: 0, dropped: 0, pending: 0 };
    if (entries.length === 0) return result;

    const valid: Array<{ id: string; fields: string[]; item: T }> = [];
    const dropped: string[] = [];
    const dropReasons = new Set<string>();
    for (const [id, fields] of entries) {
      // A decoder that throws must not turn one strange entry into a poison
      // that fails every round: it is a dead letter like any invalid entry.
      let decoded: Decoded<T>;
      try {
        decoded = this.handler.decode(fields);
      } catch (error) {
        decoded = { dead: `could not decode: ${String(error)}` };
      }
      if ('item' in decoded) valid.push({ id, fields, item: decoded.item });
      else if ('drop' in decoded) {
        dropped.push(id);
        dropReasons.add(decoded.drop);
      } else {
        await this.deadLetter(id, fields, decoded.dead);
        result.deadLettered += 1;
      }
    }
    if (dropped.length > 0) {
      await this.acknowledge(dropped);
      result.dropped += dropped.length;
      this.o.logger.warn(
        { entries: dropped.length, reasons: [...dropReasons] },
        `${this.handler.name}: entries dropped without writing`,
      );
    }
    if (valid.length === 0) return result;

    try {
      await this.handler.write(valid.map((v) => v.item));
      await this.acknowledge(valid.map((v) => v.id));
      result.written += valid.length;
      return result;
    } catch (error) {
      if (!isPermanentDataError(error)) {
        this.o.logger.error(
          { err: error, entries: valid.length },
          `${this.handler.name}: write failed; entries stay pending and will be retried`,
        );
        result.pending += valid.length;
        return result;
      }
    }

    // One entry in the batch is bad: write them one by one to find it.
    for (let i = 0; i < valid.length; i++) {
      const { id, fields, item } = valid[i]!;
      try {
        await this.handler.write([item]);
        await this.acknowledge([id]);
        result.written += 1;
      } catch (error) {
        if (isPermanentDataError(error)) {
          await this.deadLetter(id, fields, String(error));
          result.deadLettered += 1;
        } else {
          this.o.logger.error({ err: error }, `${this.handler.name}: write failed; will retry`);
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
        .xack(this.o.stream, this.o.group, ...ids)
        .xdel(this.o.stream, ...ids),
    );
  }

  /** Copies the entry to the dead-letter stream and removes it from the main one, atomically. */
  private async deadLetter(id: string, fields: string[], reason: string) {
    this.o.logger.error(
      { entryId: id, reason },
      `${this.handler.name}: entry moved to the dead letters`,
    );
    const dead = deadLetterStream(this.o.stream);
    const extra = ['source_id', id, 'reason', reason];
    const multi = this.o.redis.multi();
    if (this.o.deadLetterMaxLen === undefined) multi.xadd(dead, '*', ...fields, ...extra);
    else multi.xadd(dead, 'MAXLEN', '~', this.o.deadLetterMaxLen, '*', ...fields, ...extra);
    await execOrThrow(multi.xack(this.o.stream, this.o.group, id).xdel(this.o.stream, id));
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
export function fieldOf(fields: string[], name: string): string | undefined {
  for (let i = 0; i + 1 < fields.length; i += 2) if (fields[i] === name) return fields[i + 1];
  return undefined;
}
