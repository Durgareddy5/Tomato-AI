import type { Queryable } from '@tomato/db';
import type { TraceCursor } from '../analytics/analytics.model';
import { Params } from '../analytics/analytics.repository';

export interface TraceListFilters {
  from: Date;
  to: Date;
  teamId?: string;
  status?: string;
  provider?: string;
  model?: string;
  route?: string;
  sessionId?: string;
  traceId?: string;
  minLatencyMs?: number;
  cursor?: TraceCursor;
  limit: number;
}

/** What a list row shows: enough to spot the request; the detail has everything. */
const SUMMARY_COLUMNS = `
  request_id, created_at, trace_id, span_id, parent_span_id, session_id, client_request_id,
  team_id, key_prefix, route, status, http_status, error_code, stream, requested_model,
  provider, model, fallback_used, attempt_count, prompt_tokens, completion_tokens,
  cost_inr, latency_ms, ttft_ms, overhead_ms, prompt_name, prompt_label, prompt_version`;

export type TraceSummary = Record<string, unknown> & { request_id: string; created_at: Date };

/** The most requests and spans one trace's detail returns (an agent conversation is far below). */
export const RELATED_LIMIT = 200;
export const SPANS_LIMIT = 500;

/**
 * Trace drill-down (§10.6): the list behind every chart, and one request
 * with its attempts and the rest of its trace (the waterfall).
 */
export class TracesRepository {
  constructor(private readonly db: Queryable) {}

  /**
   * Newest first, `limit` rows plus a cursor when there are more. The time
   * range prunes partitions; the cursor is a keyset (created_at,
   * request_id), so pages never skip or repeat a row as new traces arrive.
   */
  async list(f: TraceListFilters): Promise<{ rows: TraceSummary[]; more: boolean }> {
    const p = new Params();
    const conditions = [`created_at >= ${p.add(f.from)}`, `created_at <= ${p.add(f.to)}`];
    const equals: Array<[string, string | undefined]> = [
      ['team_id', f.teamId],
      ['status', f.status],
      ['provider', f.provider],
      ['model', f.model],
      ['route', f.route],
      ['session_id', f.sessionId],
      ['trace_id', f.traceId],
    ];
    for (const [column, value] of equals) {
      if (value !== undefined) conditions.push(`${column} = ${p.add(value)}`);
    }
    if (f.minLatencyMs !== undefined) conditions.push(`latency_ms >= ${p.add(f.minLatencyMs)}`);
    if (f.cursor) {
      conditions.push(
        `(created_at, request_id) < (${p.add(f.cursor.createdAt)}, ${p.add(f.cursor.requestId)})`,
      );
    }
    const { rows } = await this.db.query<TraceSummary>(
      `SELECT ${SUMMARY_COLUMNS} FROM obs.traces
        WHERE ${conditions.join(' AND ')}
        ORDER BY created_at DESC, request_id DESC
        LIMIT ${p.add(f.limit + 1)}`,
      p.values,
    );
    const more = rows.length > f.limit;
    return { rows: more ? rows.slice(0, f.limit) : rows, more };
  }

  /**
   * One request: its full row, its attempts, and the other requests and
   * agent spans of the same trace. The request id alone finds it: each
   * partition's primary key starts with request_id.
   */
  async detail(requestId: string) {
    const trace = await this.db.query<TraceSummary & { trace_id: string }>(
      `SELECT * FROM obs.traces WHERE request_id = $1 ORDER BY created_at LIMIT 1`,
      [requestId],
    );
    const row = trace.rows[0];
    if (!row) return undefined;
    const [attempts, requests, spans] = await Promise.all([
      this.db.query(
        `SELECT attempt_no, provider, model, outcome, http_status, retry_after_ms, duration_ms, retry
           FROM obs.trace_attempts
          WHERE request_id = $1 AND created_at = $2
          ORDER BY attempt_no`,
        [row.request_id, row.created_at],
      ),
      this.db.query(
        `SELECT ${SUMMARY_COLUMNS} FROM obs.traces
          WHERE trace_id = $1 ORDER BY created_at, request_id LIMIT ${RELATED_LIMIT}`,
        [row.trace_id],
      ),
      this.db.query(
        `SELECT span_id, parent_span_id, created_at, session_id, team_id, name, kind, status,
                duration_ms, attrs
           FROM obs.trace_spans
          WHERE trace_id = $1 ORDER BY created_at, span_id LIMIT ${SPANS_LIMIT}`,
        [row.trace_id],
      ),
    ]);
    return { trace: row, attempts: attempts.rows, requests: requests.rows, spans: spans.rows };
  }
}
