import type { TraceEvent } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import {
  ATTEMPT_COLUMN_NAMES,
  attemptRows,
  AUDIT_COLUMN_NAMES,
  auditRows,
  buildRollups,
  ROLLUP_COLUMN_NAMES,
  rollupRow,
  TRACE_COLUMN_NAMES,
  traceRow,
} from './trace-rows';

export interface TraceBatchResult {
  /** New trace rows (each with its attempts and rollup increments). */
  inserted: number;
  /** Events already stored (a redelivery, or a resend by the gateway's buffer): no effect. */
  duplicates: number;
  /** New platform.pii_restore_audit rows. */
  audited: number;
}

/**
 * Writes a batch of trace events (§10.3). Call it inside ONE transaction:
 * the traces, their attempts and their rollup increments commit together.
 *
 * Exactly-once, rollups included: the trace insert is ON CONFLICT DO
 * NOTHING, and only the rows it actually inserted (RETURNING) get attempts
 * and rollup increments. A redelivered batch inserts nothing, so it cannot
 * count a request twice.
 *
 * Rows are sent in request-id order and rollups in key order, so two
 * workers writing overlapping batches lock rows in the same order and
 * cannot deadlock.
 *
 * PII restore audit (§8.2): rows for every event that gave values back,
 * chat or restore API. (request_id, token_type) is unique, so a
 * redelivered event adds nothing. Restore-API events (kind pii_restore)
 * are audit only: they are not chat traffic, so they never become trace
 * rows or count in the rollups.
 */
export async function writeTraceBatch(
  db: Queryable,
  events: readonly TraceEvent[],
): Promise<TraceBatchResult> {
  // The same event twice in one batch (the gateway resending part of its
  // buffer): keep the first, since ON CONFLICT cannot see a row of the same statement.
  const unique = new Map<string, TraceEvent>();
  for (const e of events) if (!unique.has(e.requestId)) unique.set(e.requestId, e);
  const all = [...unique.values()].sort((a, b) =>
    a.requestId < b.requestId ? -1 : a.requestId > b.requestId ? 1 : 0,
  );
  const sorted = all.filter((e) => (e.kind ?? 'chat') === 'chat');

  const inserted = await insertRows<{ request_id: string }>(
    db,
    `INSERT INTO obs.traces (${TRACE_COLUMN_NAMES.join(', ')})`,
    sorted.map(traceRow),
    'ON CONFLICT (request_id, created_at) DO NOTHING RETURNING request_id',
  );
  const insertedIds = new Set(inserted.map((r) => r.request_id));
  const fresh = sorted.filter((e) => insertedIds.has(e.requestId));

  await insertRows(
    db,
    `INSERT INTO obs.trace_attempts (${ATTEMPT_COLUMN_NAMES.join(', ')})`,
    fresh.flatMap(attemptRows),
    'ON CONFLICT (request_id, attempt_no, created_at) DO NOTHING',
  );

  await insertRows(
    db,
    `INSERT INTO obs.metrics_rollup_1m AS r (${ROLLUP_COLUMN_NAMES.join(', ')})`,
    buildRollups(fresh).map(rollupRow),
    ROLLUP_UPSERT,
  );

  const audited = await insertRows(
    db,
    `INSERT INTO platform.pii_restore_audit (${AUDIT_COLUMN_NAMES.join(', ')})`,
    all.flatMap(auditRows),
    'ON CONFLICT (request_id, token_type) DO NOTHING RETURNING id',
  );

  return {
    inserted: fresh.length,
    duplicates: events.filter((e) => (e.kind ?? 'chat') === 'chat').length - fresh.length,
    audited: audited.length,
  };
}

/** An existing minute row: counters add up, histograms add bucket by bucket (obs.add_counts). */
const ROLLUP_UPSERT = (() => {
  const dimensions = new Set(['minute', 'team_id', 'provider', 'model', 'route']);
  const set = ROLLUP_COLUMN_NAMES.filter((c) => !dimensions.has(c)).map((c) =>
    c.endsWith('_hist')
      ? `${c} = obs.add_counts(r.${c}, EXCLUDED.${c})`
      : `${c} = r.${c} + EXCLUDED.${c}`,
  );
  return `ON CONFLICT (${[...dimensions].join(', ')}) DO UPDATE SET ${set.join(', ')}`;
})();

/**
 * Postgres allows 65,535 parameters per statement. A batch of traces with
 * many attempts could pass that, so long inserts are split into statements
 * that stay below it (same transaction, so still all or nothing).
 */
const MAX_PARAMS = 60_000;

export async function insertRows<R extends object = object>(
  db: Queryable,
  head: string,
  rows: readonly unknown[][],
  tail: string,
): Promise<R[]> {
  if (rows.length === 0) return [];
  const width = rows[0]!.length;
  const perStatement = Math.max(1, Math.floor(MAX_PARAMS / width));
  const out: R[] = [];
  for (let start = 0; start < rows.length; start += perStatement) {
    const chunk = rows.slice(start, start + perStatement);
    const params: unknown[] = [];
    const tuples = chunk.map((row) => {
      const placeholders = row.map((value) => {
        params.push(value);
        return `$${params.length}`;
      });
      return `(${placeholders.join(', ')})`;
    });
    const result = await db.query<R>(`${head} VALUES ${tuples.join(', ')} ${tail}`, params);
    out.push(...result.rows);
  }
  return out;
}
