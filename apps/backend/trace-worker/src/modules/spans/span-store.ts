import type { SpanEvent } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import { insertRows } from '../traces/trace-store';

/** obs.trace_spans columns, each with its value: columns and values cannot drift apart. */
const SPAN_COLUMNS: ReadonlyArray<readonly [string, (e: SpanEvent) => unknown]> = [
  ['trace_id', (e) => e.traceId],
  ['span_id', (e) => e.spanId],
  ['parent_span_id', (e) => e.parentSpanId ?? null],
  ['created_at', (e) => new Date(e.atMs)],
  ['session_id', (e) => e.sessionId ?? null],
  ['team_id', (e) => e.teamId ?? null],
  ['name', (e) => e.name],
  ['kind', (e) => e.kind],
  ['status', (e) => e.status],
  ['duration_ms', (e) => e.durationMs],
  ['attrs', (e) => JSON.stringify(e.attrs)],
];
export const SPAN_COLUMN_NAMES = SPAN_COLUMNS.map(([name]) => name);
export const spanRow = (e: SpanEvent): unknown[] => SPAN_COLUMNS.map(([, value]) => value(e));

/**
 * Writes a batch of application spans (§12.5) into obs.trace_spans.
 * Idempotent: (trace_id, span_id, created_at) is the key, so a redelivered
 * batch inserts nothing. The same span twice in one batch keeps the first
 * (ON CONFLICT cannot see a row of the same statement). Rows go in key
 * order, so two workers cannot deadlock on overlapping batches.
 */
export async function writeSpanBatch(
  db: Queryable,
  events: readonly SpanEvent[],
): Promise<{ inserted: number; duplicates: number }> {
  const unique = new Map<string, SpanEvent>();
  for (const e of events) {
    const key = `${e.traceId}:${e.spanId}`;
    if (!unique.has(key)) unique.set(key, e);
  }
  const sorted = [...unique.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, e]) => e);
  const inserted = await insertRows<{ span_id: string }>(
    db,
    `INSERT INTO obs.trace_spans (${SPAN_COLUMN_NAMES.join(', ')})`,
    sorted.map(spanRow),
    'ON CONFLICT (trace_id, span_id, created_at) DO NOTHING RETURNING span_id',
  );
  return { inserted: inserted.length, duplicates: events.length - inserted.length };
}
