import type { Queryable } from '@tomato/db';
import type { RollupSums, TimeRange } from './analytics.model';

/** Collects parameters and returns their $n placeholders: no value is ever put in the SQL. */
export class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

export interface RollupFilters {
  teamId?: string;
  provider?: string;
  model?: string;
  route?: string;
}

/** A grouping: SQL expressions and the names they are returned under. Fixed lists only. */
interface Grouping {
  columns: ReadonlyArray<readonly [sql: string, alias: string]>;
  /** Adds the team's name (LEFT JOIN, so the platform account and unknown ids stay). */
  teamName?: boolean;
}

const ROLLUP_GROUPS: Record<'team' | 'provider' | 'model' | 'route', Grouping> = {
  team: { columns: [['r.team_id', 'team_id']], teamName: true },
  provider: { columns: [['r.provider', 'provider']] },
  model: {
    columns: [
      ['r.provider', 'provider'],
      ['r.model', 'model'],
    ],
  },
  route: { columns: [['r.route', 'route']] },
};

const LEDGER_GROUPS: Record<'team' | 'provider' | 'model' | 'kind', Grouping> = {
  team: { columns: [['l.team_id', 'team_id']], teamName: true },
  provider: { columns: [['l.provider', 'provider']] },
  model: {
    columns: [
      ['l.provider', 'provider'],
      ['l.model', 'model'],
    ],
  },
  kind: { columns: [['l.kind', 'kind']] },
};

/** Sums of one group of minute rollups; histograms merged bucket by bucket (migration 007). */
const ROLLUP_SUMS = `
  sum(r.requests) AS requests, sum(r.successes) AS successes,
  sum(r.errors_4xx) AS errors_4xx, sum(r.errors_429) AS errors_429,
  sum(r.errors_5xx) AS errors_5xx, sum(r.client_aborted) AS client_aborted,
  sum(r.fallbacks) AS fallbacks, sum(r.streams) AS streams,
  sum(r.usage_estimated) AS usage_estimated,
  sum(r.prompt_tokens) AS prompt_tokens, sum(r.completion_tokens) AS completion_tokens,
  sum(r.latency_sum_ms) AS latency_sum_ms,
  sum(r.cache_hits) AS cache_hits, sum(r.cache_misses) AS cache_misses,
  obs.sum_counts(r.latency_hist) AS latency_hist,
  obs.sum_counts(r.ttft_hist) AS ttft_hist,
  obs.sum_counts(r.overhead_hist) AS overhead_hist`;

/** Outcomes where no call reached the provider (§10.6): not the provider's errors. */
export const NOT_CALLED_OUTCOMES = ['chaos', 'budget', 'probe_busy'] as const;

export type GroupRow = RollupSums & Record<string, unknown>;

export interface SpendRow {
  cost_inr: string;
  ledger_rows: string;
  requests: string;
  prompt_tokens: string;
  completion_tokens: string;
  [key: string]: unknown;
}

export interface ProviderRow {
  provider: string;
  model: string;
  attempts: string;
  calls: string;
  ok: string;
  failed: string;
  rescued: string;
  ok_p50_ms: number | null;
  ok_p95_ms: number | null;
}

/**
 * Read queries of the analytics API (§10.6). Latency and counters come
 * from the per-minute rollups (cheap for any window); money from the
 * ledger, the bill (traces may be dropped, the ledger never is); provider
 * health from the raw attempt rows (exact, 30 days).
 */
export class AnalyticsRepository {
  constructor(private readonly db: Queryable) {}

  /** One row per group (or one overall row), most requests first. */
  async metrics(
    range: TimeRange,
    filters: RollupFilters,
    groupBy?: keyof typeof ROLLUP_GROUPS,
  ): Promise<GroupRow[]> {
    const p = new Params();
    const { where } = rollupWhere(p, range, filters);
    const g = groupBy ? ROLLUP_GROUPS[groupBy] : undefined;
    const sql = g
      ? `SELECT ${selectKeys(g)}, ${ROLLUP_SUMS}
           FROM obs.metrics_rollup_1m r ${teamJoin(g, 'r')}
          WHERE ${where}
          GROUP BY ${groupKeys(g)}
          ORDER BY sum(r.requests) DESC, ${g.columns.map(([sql]) => sql).join(', ')}
          LIMIT 500`
      : `SELECT ${ROLLUP_SUMS} FROM obs.metrics_rollup_1m r WHERE ${where}`;
    return (await this.db.query<GroupRow>(sql, p.values)).rows;
  }

  /** One row per bucket from `from` to `to`, empty buckets included (so charts have no gaps). */
  async timeseries(
    range: TimeRange & { bucketMs: number },
    filters: RollupFilters,
  ): Promise<Array<GroupRow & { t: Date }>> {
    const p = new Params();
    const { where, from, to } = rollupWhere(p, range, filters);
    const bucket = p.add(`${range.bucketMs / 1000} seconds`);
    const sql = `
      WITH agg AS (
        SELECT date_bin(${bucket}::interval, r.minute, TIMESTAMPTZ 'epoch') AS bucket, ${ROLLUP_SUMS}
          FROM obs.metrics_rollup_1m r
         WHERE ${where}
         GROUP BY 1
      )
      SELECT s.t, agg.*
        FROM generate_series(${from}::timestamptz, ${to}::timestamptz, ${bucket}::interval) AS s(t)
        LEFT JOIN agg ON agg.bucket = s.t
       ORDER BY s.t`;
    return (await this.db.query<GroupRow & { t: Date }>(sql, p.values)).rows;
  }

  /** Spend from the ledger: the total, per group, and per bucket. All kinds count (adjustments too). */
  async spend(
    range: TimeRange & { bucketMs: number },
    teamId: string | undefined,
    groupBy: keyof typeof LEDGER_GROUPS,
  ): Promise<{ total: SpendRow; groups: SpendRow[]; series: Array<SpendRow & { t: Date }> }> {
    // Each query numbers its own parameters.
    const ledger = () => {
      const p = new Params();
      const from = p.add(range.from);
      const to = p.add(range.to);
      const team = teamId ? ` AND l.team_id = ${p.add(teamId)}` : '';
      return { p, from, to, where: `l.created_at >= ${from} AND l.created_at <= ${to}${team}` };
    };
    const sums = `
      coalesce(sum(l.cost_inr), 0)::numeric(38,16)::text AS cost_inr,
      count(*) AS ledger_rows,
      count(DISTINCT l.request_id) FILTER (WHERE l.kind <> 'adjustment') AS requests,
      coalesce(sum(l.prompt_tokens), 0) AS prompt_tokens,
      coalesce(sum(l.completion_tokens), 0) AS completion_tokens`;
    const g = LEDGER_GROUPS[groupBy];

    const t = ledger();
    const total = await this.db.query<SpendRow>(
      `SELECT ${sums} FROM platform.usage_ledger l WHERE ${t.where}`,
      t.p.values,
    );
    const q = ledger();
    const groups = await this.db.query<SpendRow>(
      `SELECT ${selectKeys(g)}, ${sums}
         FROM platform.usage_ledger l ${teamJoin(g, 'l')}
        WHERE ${q.where}
        GROUP BY ${groupKeys(g)}
        ORDER BY sum(l.cost_inr) DESC, ${g.columns.map(([sql]) => sql).join(', ')}
        LIMIT 500`,
      q.p.values,
    );
    const b = ledger();
    const bucket = b.p.add(`${range.bucketMs / 1000} seconds`);
    const series = await this.db.query<SpendRow & { t: Date }>(
      `WITH agg AS (
         SELECT date_bin(${bucket}::interval, l.created_at, TIMESTAMPTZ 'epoch') AS bucket, ${sums}
           FROM platform.usage_ledger l
          WHERE ${b.where}
          GROUP BY 1
       )
       SELECT s.t,
              coalesce(agg.cost_inr, '0.0000000000000000') AS cost_inr,
              coalesce(agg.ledger_rows, 0) AS ledger_rows, coalesce(agg.requests, 0) AS requests,
              coalesce(agg.prompt_tokens, 0) AS prompt_tokens,
              coalesce(agg.completion_tokens, 0) AS completion_tokens
         FROM generate_series(${b.from}::timestamptz, ${b.to}::timestamptz, ${bucket}::interval) AS s(t)
         LEFT JOIN agg ON agg.bucket = s.t
        ORDER BY s.t`,
      b.p.values,
    );
    return { total: total.rows[0]!, groups: groups.rows, series: series.rows };
  }

  /**
   * Provider health from the attempt rows, per provider and model:
   * - calls: attempts that reached the provider (not chaos, budget or a busy probe);
   * - failed: calls that did not return ok; their error rate is the provider's REAL one;
   * - rescued: failed calls whose request still succeeded (a retry or a fallback),
   *   failures the client never saw;
   * - p50/p95 of successful calls, exact (percentile_cont on raw rows).
   * Plus the count of every outcome.
   */
  async providers(
    range: TimeRange,
    teamId: string | undefined,
  ): Promise<{
    rows: ProviderRow[];
    outcomes: Array<{ provider: string; model: string; outcome: string; n: string }>;
  }> {
    const attempts = () => {
      const p = new Params();
      const from = p.add(range.from);
      const to = p.add(range.to);
      const team = teamId ? ` AND a.team_id = ${p.add(teamId)}` : '';
      return { p, from, to, where: `a.created_at >= ${from} AND a.created_at <= ${to}${team}` };
    };
    const q = attempts();
    const notCalled = q.p.add(NOT_CALLED_OUTCOMES);
    const failed = `a.outcome <> 'ok' AND a.outcome <> ALL(${notCalled})`;
    const rows = await this.db.query<ProviderRow>(
      `SELECT a.provider, a.model,
              count(*) AS attempts,
              count(*) FILTER (WHERE a.outcome <> ALL(${notCalled})) AS calls,
              count(*) FILTER (WHERE a.outcome = 'ok') AS ok,
              count(*) FILTER (WHERE ${failed}) AS failed,
              count(*) FILTER (WHERE ${failed} AND t.status = 'success') AS rescued,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY a.duration_ms)
                FILTER (WHERE a.outcome = 'ok') AS ok_p50_ms,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY a.duration_ms)
                FILTER (WHERE a.outcome = 'ok') AS ok_p95_ms
         FROM obs.trace_attempts a
         -- The trace's own partition: same created_at, and the range prunes the rest.
         LEFT JOIN obs.traces t
           ON t.request_id = a.request_id AND t.created_at = a.created_at
          AND t.created_at >= ${q.from} AND t.created_at <= ${q.to}
        WHERE ${q.where}
        GROUP BY a.provider, a.model
        ORDER BY a.provider, a.model`,
      q.p.values,
    );
    const o = attempts();
    const outcomes = await this.db.query<{
      provider: string;
      model: string;
      outcome: string;
      n: string;
    }>(
      `SELECT a.provider, a.model, a.outcome, count(*) AS n
         FROM obs.trace_attempts a
        WHERE ${o.where}
        GROUP BY 1, 2, 3
        ORDER BY 1, 2, 3`,
      o.p.values,
    );
    return { rows: rows.rows, outcomes: outcomes.rows };
  }
}

function rollupWhere(p: Params, range: TimeRange, f: RollupFilters) {
  const from = p.add(range.from);
  const to = p.add(range.to);
  const conditions = [`r.minute >= ${from}`, `r.minute <= ${to}`];
  if (f.teamId) conditions.push(`r.team_id = ${p.add(f.teamId)}`);
  if (f.provider) conditions.push(`r.provider = ${p.add(f.provider)}`);
  if (f.model) conditions.push(`r.model = ${p.add(f.model)}`);
  if (f.route) conditions.push(`r.route = ${p.add(f.route)}`);
  return { where: conditions.join(' AND '), from, to };
}

const selectKeys = (g: Grouping) =>
  [
    ...g.columns.map(([sql, alias]) => `${sql} AS ${alias}`),
    ...(g.teamName ? ['t.name AS team_name'] : []),
  ].join(', ');

const groupKeys = (g: Grouping) =>
  [...g.columns.map(([sql]) => sql), ...(g.teamName ? ['t.name'] : [])].join(', ');

const teamJoin = (g: Grouping, alias: 'r' | 'l') =>
  g.teamName ? `LEFT JOIN platform.teams t ON t.id = ${alias}.team_id` : '';
