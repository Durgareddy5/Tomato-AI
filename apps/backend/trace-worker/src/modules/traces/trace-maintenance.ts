import type { Queryable } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { TracePartitions } from './trace-partitions';
import { PARTITION_DAYS_AHEAD, traceWindow, utcDay } from './trace-rows';

const DAY_MS = 86_400_000;
/** Rows deleted per statement: short transactions, no long lock on the rollups. */
export const ROLLUP_DELETE_BATCH = 5_000;

export interface TraceMaintenanceOptions {
  /** The pool: every statement commits on its own. */
  db: Queryable;
  partitions: TracePartitions;
  logger: Logger;
  /** Days of traces kept (whole partitions are dropped after). */
  traceRetentionDays: number;
  /** Days of per-minute rollups kept. */
  rollupRetentionDays: number;
  now?: () => number;
}

export interface MaintenanceResult {
  partitionsCreated: number;
  partitionsDropped: number;
  rollupsDeleted: number;
}

/**
 * Trace storage upkeep (§10.3, §13.5), run by every worker at start and
 * then every hour. Every step is safe with several workers at once
 * (advisory lock in the partition functions; a DELETE of old rows done
 * twice deletes nothing the second time), so no Redis lock is needed.
 *
 * 1. Partitions for today and the next PARTITION_DAYS_AHEAD days, so the
 *    writer rarely creates one itself (and never has to after a long
 *    outage). Rechecked, not taken from memory, in case one was dropped.
 * 2. Retention: whole days before the window are dropped (instant).
 * 3. Rollups older than their retention, deleted in small batches.
 */
export class TraceMaintenance {
  private readonly now: () => number;

  constructor(private readonly o: TraceMaintenanceOptions) {
    this.now = o.now ?? Date.now;
  }

  async runOnce(): Promise<MaintenanceResult> {
    const now = this.now();
    const ahead = Array.from({ length: PARTITION_DAYS_AHEAD + 1 }, (_, i) =>
      utcDay(now + i * DAY_MS),
    );
    const partitionsCreated = await this.o.partitions.ensure(ahead, { recheck: true });

    const { oldest } = traceWindow(now, this.o.traceRetentionDays);
    const partitionsDropped = await this.o.db
      .query<{ n: number }>('SELECT obs.drop_partitions_before($1::date) AS n', [oldest])
      .then((r) => r.rows[0]!.n);
    this.o.partitions.forgetBefore(oldest);

    const rollupCutoff = new Date(now - this.o.rollupRetentionDays * DAY_MS);
    let rollupsDeleted = 0;
    for (;;) {
      const result = await this.o.db.query(
        `DELETE FROM obs.metrics_rollup_1m
          WHERE ctid = ANY (ARRAY(SELECT ctid FROM obs.metrics_rollup_1m
                                   WHERE minute < $1 LIMIT $2))`,
        [rollupCutoff, ROLLUP_DELETE_BATCH],
      );
      rollupsDeleted += result.rowCount ?? 0;
      if ((result.rowCount ?? 0) < ROLLUP_DELETE_BATCH) break;
    }

    return { partitionsCreated, partitionsDropped, rollupsDeleted };
  }

  /** Every `everyMs` until `signal` aborts. A failed run is logged; the next one retries. */
  async run(signal: AbortSignal, everyMs: number): Promise<void> {
    while (!signal.aborted) {
      try {
        const result = await this.runOnce();
        const changed =
          result.partitionsCreated + result.partitionsDropped + result.rollupsDeleted > 0;
        this.o.logger[changed ? 'info' : 'debug'](result, 'trace maintenance done');
      } catch (error) {
        this.o.logger.error({ err: error }, 'trace maintenance failed; retrying next round');
      }
      await sleep(everyMs, signal);
    }
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
