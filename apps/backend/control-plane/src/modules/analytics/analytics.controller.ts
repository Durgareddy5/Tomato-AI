import { parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import {
  dimension,
  ratio,
  seriesRange,
  toCount,
  toMetrics,
  windowDto,
  windowRange,
} from './analytics.model';
import {
  NOT_CALLED_OUTCOMES,
  type AnalyticsRepository,
  type RollupFilters,
} from './analytics.repository';
import { metricsQuery, providersQuery, spendQuery, timeseriesQuery } from './analytics.validator';
import type { PipelineHealth } from './pipeline-health';

type Row = Record<string, unknown>;

/**
 * The analytics API (§10.6), admin only. Every answer names its exact
 * window (from, to) so a chart and its drill-down (GET /api/traces with the
 * same from/to) show the same requests.
 */
export class AnalyticsController {
  constructor(
    private readonly repo: AnalyticsRepository,
    private readonly pipeline: PipelineHealth,
    private readonly now: () => number = Date.now,
  ) {}

  /** GET /api/analytics/metrics: counters, rates and percentiles, overall or per group. */
  metrics = async (req: Request, res: Response) => {
    const q = parseRequest(metricsQuery, req.query);
    const range = windowRange(q.window, this.now());
    const rows = await this.repo.metrics(range, filtersOf(q), q.group_by);
    res.json({
      window: windowDto(range),
      group_by: q.group_by ?? null,
      data: rows.map((r) => ({ ...keysOf(r), ...toMetrics(r) })),
    });
  };

  /** GET /api/analytics/timeseries: the same metrics per bucket, no gaps. */
  timeseries = async (req: Request, res: Response) => {
    const q = parseRequest(timeseriesQuery, req.query);
    const range = seriesRange(q.window, this.now());
    const rows = await this.repo.timeseries(range, filtersOf(q));
    res.json({
      window: windowDto(range),
      data: rows.map((r) => ({ t: r.t.toISOString(), ...toMetrics(r) })),
    });
  };

  /** GET /api/analytics/spend: ₹ from the ledger (the bill), exact decimal strings. */
  spend = async (req: Request, res: Response) => {
    const q = parseRequest(spendQuery, req.query);
    const range = seriesRange(q.window, this.now());
    const { total, groups, series } = await this.repo.spend(range, q.team_id, q.group_by);
    res.json({
      window: windowDto(range),
      group_by: q.group_by,
      total: money(total),
      data: groups.map((g) => ({ ...keysOf(g, { platformAccount: true }), ...money(g) })),
      series: series.map((s) => ({ t: s.t.toISOString(), ...money(s) })),
    });
  };

  /** GET /api/analytics/providers: each provider's real error rate and call latency. */
  providers = async (req: Request, res: Response) => {
    const q = parseRequest(providersQuery, req.query);
    const range = windowRange(q.window, this.now());
    const { rows, outcomes } = await this.repo.providers(range, q.team_id);
    res.json({
      window: windowDto(range),
      data: rows.map((r) => {
        const counts: Record<string, number> = {};
        for (const o of outcomes) {
          if (o.provider === r.provider && o.model === r.model) counts[o.outcome] = toCount(o.n);
        }
        const calls = toCount(r.calls);
        const failed = toCount(r.failed);
        return {
          provider: r.provider,
          model: r.model,
          attempts: toCount(r.attempts),
          calls,
          ok: toCount(r.ok),
          failed,
          error_rate: ratio(failed, calls),
          rescued: toCount(r.rescued),
          not_called: Object.fromEntries(NOT_CALLED_OUTCOMES.map((o) => [o, counts[o] ?? 0])),
          outcomes: counts,
          ok_latency_ms: { p50: round1(r.ok_p50_ms), p95: round1(r.ok_p95_ms) },
        };
      }),
    });
  };

  /** GET /api/analytics/pipeline: queue lag, losses, "data delayed by N s". */
  pipelineHealth = async (_req: Request, res: Response) => {
    res.json(await this.pipeline.check());
  };
}

const filtersOf = (q: {
  team_id?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  route?: string | undefined;
}): RollupFilters => ({
  ...(q.team_id && { teamId: q.team_id }),
  ...(q.provider && { provider: q.provider }),
  ...(q.model && { model: q.model }),
  ...(q.route && { route: q.route }),
});

/**
 * The grouping columns of a row, as returned to clients: '' and the nil
 * team become null. In the ledger a null team is the platform account
 * (shadow traffic); in the rollups, requests that failed authentication.
 */
function keysOf(row: Row, options: { platformAccount?: boolean } = {}) {
  const out: Row = {};
  if ('team_id' in row) {
    out.team_id = options.platformAccount
      ? (row.team_id ?? null)
      : dimension(row.team_id as string);
    out.team_name = row.team_name ?? null;
  }
  for (const key of ['provider', 'model', 'route', 'kind'] as const) {
    if (key in row) out[key] = dimension(row[key] as string | null);
  }
  return out;
}

const money = (r: Row) => ({
  cost_inr: String(r.cost_inr),
  requests: toCount(r.requests as string),
  ledger_rows: toCount(r.ledger_rows as string),
  tokens: {
    prompt: toCount(r.prompt_tokens as string),
    completion: toCount(r.completion_tokens as string),
  },
});

const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);
