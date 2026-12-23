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

export interface SessionListFilters {
  from: Date;
  to: Date;
  teamId?: string;
  route?: string;
  /** Keyset: (last activity, session id). */
  cursor?: TraceCursor;
  limit: number;
}

export interface SessionSummary {
  session_id: string;
  team_id: string | null;
  started_at: Date;
  last_at: Date;
  requests: number;
  turns: number;
  errors: number;
  fallbacks: number;
  tokens: string;
  cost_inr: string;
  routes: string[];
  models: string[];
}

/** The most requests one conversation's timeline returns (the refund agent allows 30 turns). */
export const SESSION_LIMIT = 500;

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
   * Agent conversations (§10.2): requests grouped by (team, session id),
   * most recently active first. A session id is the client's own value, so
   * it is only unique within a team: the team is part of the key. Keyset
   * pages on (last activity, session id).
   */
  async sessions(f: SessionListFilters): Promise<{ rows: SessionSummary[]; more: boolean }> {
    const p = new Params();
    const where = [
      `created_at >= ${p.add(f.from)}`,
      `created_at <= ${p.add(f.to)}`,
      'session_id IS NOT NULL',
    ];
    if (f.teamId) where.push(`team_id = ${p.add(f.teamId)}`);
    if (f.route) where.push(`route = ${p.add(f.route)}`);
    const having = f.cursor
      ? `HAVING (max(created_at), session_id) < (${p.add(f.cursor.createdAt)}, ${p.add(f.cursor.requestId)})`
      : '';
    const { rows } = await this.db.query<SessionSummary>(
      `SELECT session_id, team_id,
              min(created_at) AS started_at, max(created_at) AS last_at,
              count(*)::int AS requests,
              count(DISTINCT trace_id)::int AS turns,
              (count(*) FILTER (WHERE status <> 'success'))::int AS errors,
              (count(*) FILTER (WHERE fallback_used))::int AS fallbacks,
              COALESCE(sum(prompt_tokens + completion_tokens), 0)::bigint::text AS tokens,
              COALESCE(sum(cost_inr), 0)::text AS cost_inr,
              array_remove(array_agg(DISTINCT route), NULL) AS routes,
              array_remove(array_agg(DISTINCT model), NULL) AS models
         FROM obs.traces
        WHERE ${where.join(' AND ')}
        GROUP BY team_id, session_id
        ${having}
        ORDER BY max(created_at) DESC, session_id DESC
        LIMIT ${p.add(f.limit + 1)}`,
      p.values,
    );
    const more = rows.length > f.limit;
    return { rows: more ? rows.slice(0, f.limit) : rows, more };
  }

  /**
   * One conversation as a timeline: its requests in order (with previews,
   * which are sampled and PII-tokenized, §10.5) and the agent's spans of
   * the same traces (turns and tool calls).
   */
  async session(teamId: string, sessionId: string, from: Date, to: Date) {
    const requests = await this.db.query<TraceSummary & { trace_id: string }>(
      `SELECT ${SUMMARY_COLUMNS}, finish_reason, cache_decision, schema_valid, repair_used,
              pii_applied, blocked_topic, prompt_preview, response_preview
         FROM obs.traces
        WHERE team_id = $1 AND session_id = $2 AND created_at >= $3 AND created_at <= $4
        ORDER BY created_at, request_id
        LIMIT ${SESSION_LIMIT}`,
      [teamId, sessionId, from, to],
    );
    const traceIds = [...new Set(requests.rows.map((r) => r.trace_id))];
    const first = requests.rows[0]?.created_at;
    // An agent's turn span starts a moment before its first request: a margin
    // keeps it, while the range still prunes partitions.
    const spans =
      traceIds.length === 0 || !first
        ? { rows: [] }
        : await this.db.query(
            `SELECT trace_id, span_id, parent_span_id, created_at, name, kind, status, duration_ms, attrs
               FROM obs.trace_spans
              WHERE trace_id = ANY($1) AND created_at >= $2 AND created_at <= $3
              ORDER BY created_at, span_id
              LIMIT ${SPANS_LIMIT * 4}`,
            [traceIds, new Date(first.getTime() - 10 * 60_000), to],
          );
    return { requests: requests.rows, spans: spans.rows };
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
    // One after another: `db` may be a single client (a transaction), which runs
    // one query at a time. Three small indexed lookups; the order costs little.
    const attempts = await this.db.query(
      `SELECT attempt_no, provider, model, outcome, http_status, retry_after_ms, duration_ms, retry
         FROM obs.trace_attempts
        WHERE request_id = $1 AND created_at = $2
        ORDER BY attempt_no`,
      [row.request_id, row.created_at],
    );
    const requests = await this.db.query(
      `SELECT ${SUMMARY_COLUMNS} FROM obs.traces
        WHERE trace_id = $1 ORDER BY created_at, request_id LIMIT ${RELATED_LIMIT}`,
      [row.trace_id],
    );
    const spans = await this.db.query(
      `SELECT span_id, parent_span_id, created_at, session_id, team_id, name, kind, status,
              duration_ms, attrs
         FROM obs.trace_spans
        WHERE trace_id = $1 ORDER BY created_at, span_id LIMIT ${SPANS_LIMIT}`,
      [row.trace_id],
    );
    return { trace: row, attempts: attempts.rows, requests: requests.rows, spans: spans.rows };
  }
}
