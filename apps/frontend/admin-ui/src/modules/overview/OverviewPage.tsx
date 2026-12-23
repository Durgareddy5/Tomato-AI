import { useQuery } from '@tanstack/react-query';
import { ArrowRight, RefreshCw, TriangleAlert } from 'lucide-react';
import { useMemo, useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/api/client';
import type {
  MetricsResponse,
  PipelineResponse,
  ProvidersResponse,
  SpendResponse,
  TimeseriesResponse,
  WindowName,
} from '@/api/types';
import { WINDOWS, useScope } from '@/app/scope';
import { BarList } from '@/components/charts/bar-list';
import { ChartCard } from '@/components/charts/chart-card';
import { type ChartRow, ChartLegend, type Series, TimeChart } from '@/components/charts/time-chart';
import { StatTile } from '@/components/domain/stat-tile';
import { PageHeader, WindowPicker } from '@/components/layout/page-header';
import { Button } from '@/components/ui/button';
import { Card, CardHeader } from '@/components/ui/card';
import { Callout, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Segmented } from '@/components/ui/segmented';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { useAccess } from '@/modules/auth/useMe';
import {
  formatCount,
  formatDateTime,
  formatInr,
  formatMs,
  formatPercent,
  formatTime,
} from '@/utils/format';

const REFRESH_MS = 30_000;

function useAnalytics<T>(path: string, query: Record<string, string | undefined>, enabled = true) {
  return useQuery({
    queryKey: ['analytics', path, query],
    queryFn: () => api.get<T>(path, query),
    refetchInterval: REFRESH_MS,
    enabled,
  });
}

export function OverviewPage() {
  const scope = useScope();
  const access = useAccess();
  const q = { window: scope.window, team_id: scope.teamId ?? undefined };

  const metrics = useAnalytics<MetricsResponse>('/analytics/metrics', q);
  const series = useAnalytics<TimeseriesResponse>('/analytics/timeseries', q);
  const spend = useAnalytics<SpendResponse>('/analytics/spend', {
    ...q,
    group_by: scope.teamId ? 'model' : 'team',
  });
  const providers = useAnalytics<ProvidersResponse>('/analytics/providers', q);
  const routes = useAnalytics<MetricsResponse>('/analytics/metrics', { ...q, group_by: 'route' });
  const pipeline = useAnalytics<PipelineResponse>(
    '/analytics/pipeline',
    {},
    access.isPlatformAdmin,
  );

  const m = metrics.data?.data[0];
  const points = series.data?.data ?? [];
  const spendByT = useMemo(
    () => new Map((spend.data?.series ?? []).map((s) => [s.t, Number(s.cost_inr)])),
    [spend.data],
  );

  const windowLabel = WINDOWS.find((w) => w.value === scope.window)?.long ?? scope.window;
  const updated = Math.max(metrics.dataUpdatedAt, series.dataUpdatedAt);
  const refreshing = metrics.isFetching || series.isFetching || spend.isFetching;
  const refetchAll = () => {
    void metrics.refetch();
    void series.refetch();
    void spend.refetch();
    void providers.refetch();
    void routes.refetch();
    if (access.isPlatformAdmin) void pipeline.refetch();
  };

  /** The traces list in the same scope, optionally filtered (a drill-down). */
  const tracesLink = (filters: Record<string, string> = {}) => {
    const p = new URLSearchParams(scope.search);
    for (const [k, v] of Object.entries(filters)) p.set(k, v);
    const s = p.toString();
    return s ? `/traces?${s}` : '/traces';
  };
  const errors = m ? m.requests - m.successes : 0;

  return (
    <>
      <PageHeader
        title="Overview"
        description={`${scope.teamId ? (scope.teamName ?? 'Team') : 'All teams'} · ${windowLabel}`}
        actions={
          <>
            <span className="hidden text-xs text-muted sm:inline" aria-live="polite">
              {updated ? `Updated ${formatTime(new Date(updated).toISOString())}` : ''}
            </span>
            <Button size="sm" onClick={refetchAll} aria-label="Refresh now" disabled={refreshing}>
              <RefreshCw className={refreshing ? 'animate-spin' : undefined} />
              <span className="hidden sm:inline">Refresh</span>
            </Button>
            <WindowPicker />
          </>
        }
      />

      {access.isPlatformAdmin && pipeline.data && pipeline.data.status !== 'ok' && (
        <Callout
          tone="warning"
          icon={<TriangleAlert />}
          className="mb-5"
          title={
            pipeline.data.status === 'redis_unreachable'
              ? 'The trace pipeline can’t be checked'
              : `Data is delayed by ${formatMs(pipeline.data.data_delayed_ms)}`
          }
          action={
            <Button size="sm" asChild>
              <Link to={`/pipeline${scope.search}`}>Pipeline health</Link>
            </Button>
          }
        >
          Requests from the last moments may not be counted yet. Gateway traffic itself is
          unaffected.
        </Callout>
      )}

      <section
        aria-label="Key numbers"
        className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6"
      >
        <StatTile
          label="Requests"
          isLoading={metrics.isPending}
          value={formatCount(m?.requests)}
          detail={m ? `${formatCount(m.streams)} streamed` : undefined}
          trend={points.map((p) => p.requests)}
          to={tracesLink()}
        />
        <StatTile
          label="Error rate"
          isLoading={metrics.isPending}
          value={formatPercent(m?.error_rate)}
          detail={
            m
              ? errors === 0
                ? 'No failed requests'
                : `${formatCount(m.errors.server_5xx)} 5xx · ${formatCount(m.errors.rate_limited_429)} 429`
              : undefined
          }
          tone={
            (m?.server_error_rate ?? 0) >= 0.05
              ? 'danger'
              : (m?.error_rate ?? 0) >= 0.05
                ? 'warning'
                : undefined
          }
          trend={points.map((p) => p.error_rate)}
          color="var(--chart-8)"
        />
        <StatTile
          label="Latency p95"
          isLoading={metrics.isPending}
          value={formatMs(m?.latency_ms.p95)}
          detail={m ? `p50 ${formatMs(m.latency_ms.p50)}` : undefined}
          trend={points.map((p) => p.latency_ms.p95)}
          color="var(--chart-2)"
        />
        <StatTile
          label="Time to first token"
          isLoading={metrics.isPending}
          value={formatMs(m?.ttft_ms.p95)}
          detail="p95, streamed requests"
          trend={points.map((p) => p.ttft_ms.p95)}
          color="var(--chart-7)"
        />
        <StatTile
          label="Spend"
          isLoading={spend.isPending}
          value={formatInr(spend.data?.total.cost_inr)}
          detail={
            spend.data
              ? `${formatCount(spend.data.total.tokens.prompt + spend.data.total.tokens.completion)} tokens`
              : undefined
          }
          trend={points.map((p) => spendByT.get(p.t) ?? 0)}
          color="var(--chart-3)"
        />
        <StatTile
          label="Cache hit rate"
          isLoading={metrics.isPending}
          value={formatPercent(m?.cache.hit_rate)}
          detail={m ? `Fallback rate ${formatPercent(m.fallback_rate)}` : undefined}
          trend={points.map((p) => p.cache.hit_rate)}
          color="var(--chart-6)"
        />
      </section>

      <div className="mt-4 grid gap-4 lg:grid-cols-2">
        <TrafficChart
          window={scope.window}
          data={points}
          isLoading={series.isPending}
          error={series.error}
          onRetry={() => void series.refetch()}
        />
        <LatencyChart
          window={scope.window}
          data={points}
          isLoading={series.isPending}
          error={series.error}
          onRetry={() => void series.refetch()}
        />
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <div className="lg:col-span-2">
          <SpendChart
            window={scope.window}
            data={points.map((p) => ({ t: p.t, cost: spendByT.get(p.t) ?? 0 }))}
            isLoading={spend.isPending || series.isPending}
            error={spend.error ?? series.error}
            onRetry={() => void spend.refetch()}
          />
        </div>
        <Card className="flex flex-col">
          <CardHeader
            title={scope.teamId ? 'Spend by model' : 'Spend by team'}
            description="From the usage ledger"
          />
          <div className="flex-1 px-4 py-4 sm:px-5">
            {spend.isPending ? (
              <SkeletonRows rows={5} className="p-0" />
            ) : spend.error ? (
              <ErrorState error={spend.error} onRetry={() => void spend.refetch()} />
            ) : (
              <BarList
                color="var(--chart-3)"
                empty="No spend in this window."
                items={[...(spend.data?.data ?? [])]
                  .sort((a, b) => Number(b.cost_inr) - Number(a.cost_inr))
                  .map((g, i) => ({
                    key: `${g.team_id ?? g.model ?? i}`,
                    label: scope.teamId
                      ? (g.model ?? 'Unknown model')
                      : (g.team_name ??
                        (g.team_id ? g.team_id : 'Platform account (shadow traffic)')),
                    value: Number(g.cost_inr),
                    display: formatInr(g.cost_inr),
                    secondary: `${formatCount(g.requests)} req`,
                    to:
                      !scope.teamId && g.team_id
                        ? `/teams/${g.team_id}?team=${g.team_id}${scope.window !== '24h' ? `&window=${scope.window}` : ''}`
                        : undefined,
                  }))}
              />
            )}
          </div>
        </Card>
      </div>

      <div className="mt-4 grid gap-4 lg:grid-cols-3">
        <Card className="min-w-0 lg:col-span-2">
          <CardHeader
            title="Models"
            description="Provider calls only: requests answered from the cache are not counted"
            actions={
              <Button size="xs" variant="ghost" asChild>
                <Link to={`/providers${scope.search}`}>
                  Live health <ArrowRight />
                </Link>
              </Button>
            }
          />
          {providers.isPending ? (
            <SkeletonRows rows={4} />
          ) : providers.error ? (
            <ErrorState error={providers.error} onRetry={() => void providers.refetch()} />
          ) : (providers.data?.data.length ?? 0) === 0 ? (
            <p className="px-5 py-10 text-center text-[13px] text-muted">
              No provider calls in this window.
            </p>
          ) : (
            <Table>
              <THead>
                <tr>
                  <TH>Model</TH>
                  <TH align="right">Calls</TH>
                  <TH align="right">Error rate</TH>
                  <TH align="right">p50</TH>
                  <TH align="right">p95</TH>
                  <TH align="right">Rescued</TH>
                </tr>
              </THead>
              <tbody>
                {providers.data!.data.map((p) => (
                  <TR key={`${p.provider}/${p.model}`}>
                    <TD>
                      <span className="block font-medium">{p.model}</span>
                      <span className="block text-xs text-muted">{p.provider}</span>
                    </TD>
                    <TD align="right">{formatCount(p.calls)}</TD>
                    <TD
                      align="right"
                      className={(p.error_rate ?? 0) >= 0.2 ? 'text-danger-foreground' : undefined}
                    >
                      {formatPercent(p.error_rate)}
                    </TD>
                    <TD align="right">{formatMs(p.ok_latency_ms.p50)}</TD>
                    <TD align="right">{formatMs(p.ok_latency_ms.p95)}</TD>
                    <TD align="right" title="Requests this model answered after another one failed">
                      {formatCount(p.rescued)}
                    </TD>
                  </TR>
                ))}
              </tbody>
            </Table>
          )}
        </Card>
        <Card className="flex flex-col">
          <CardHeader title="Top routes" description="By requests (X-Tomato-Route)" />
          <div className="flex-1 px-4 py-4 sm:px-5">
            {routes.isPending ? (
              <SkeletonRows rows={5} className="p-0" />
            ) : routes.error ? (
              <ErrorState error={routes.error} onRetry={() => void routes.refetch()} />
            ) : (
              <BarList
                empty="No requests in this window."
                items={[...(routes.data?.data ?? [])]
                  .sort((a, b) => b.requests - a.requests)
                  .map((r, i) => ({
                    key: r.route ?? `none-${i}`,
                    label: r.route ?? 'No route header',
                    value: r.requests,
                    display: formatCount(r.requests),
                    secondary: `${formatPercent(r.error_rate)} err`,
                    to: r.route ? tracesLink({ route: r.route }) : undefined,
                  }))}
              />
            )}
          </div>
        </Card>
      </div>
    </>
  );
}

type Point = TimeseriesResponse['data'][number];

function TrafficChart({
  window,
  data,
  isLoading,
  error,
  onRetry,
}: {
  window: WindowName;
  data: Point[];
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const series: Series[] = [
    { key: 'ok', label: 'Succeeded', color: 'var(--chart-1)', kind: 'bar', stackId: 'r' },
    // Failure is a state, so it wears the reserved status colour (named in the legend).
    { key: 'failed', label: 'Failed', color: 'var(--status-critical)', kind: 'bar', stackId: 'r' },
  ];
  const rows: ChartRow[] = data.map((p) => ({
    t: p.t,
    ok: p.successes,
    failed: p.requests - p.successes,
  }));
  return (
    <ChartCard
      title="Traffic"
      description="Requests per interval"
      legend={<ChartLegend series={series} />}
      isLoading={isLoading}
      error={error}
      onRetry={onRetry}
      empty={!isLoading && data.every((p) => p.requests === 0)}
      table={{
        columns: [
          { key: 't', label: 'Time' },
          { key: 'ok', label: 'Succeeded', align: 'right' },
          { key: 'failed', label: 'Failed', align: 'right' },
        ],
        rows: rows.map((r) => ({
          t: formatDateTime(r.t),
          ok: formatCount(r.ok as number),
          failed: formatCount(r.failed as number),
        })),
      }}
    >
      <TimeChart data={rows} series={series} window={window} format={formatCount} />
    </ChartCard>
  );
}

function LatencyChart({
  window,
  data,
  isLoading,
  error,
  onRetry,
}: {
  window: WindowName;
  data: Point[];
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const [metric, setMetric] = useState<'latency_ms' | 'ttft_ms' | 'overhead_ms'>('latency_ms');
  const series: Series[] = [
    { key: 'p50', label: 'p50', color: 'var(--chart-1)' },
    { key: 'p95', label: 'p95', color: 'var(--chart-2)' },
    { key: 'p99', label: 'p99', color: 'var(--chart-3)' },
  ];
  const rows: ChartRow[] = data.map((p) => ({
    t: p.t,
    p50: p[metric].p50,
    p95: p[metric].p95,
    p99: p[metric].p99,
  }));
  const descriptions = {
    latency_ms: 'Whole request, as the client saw it',
    ttft_ms: 'Until the first streamed token',
    overhead_ms: 'Time spent in the gateway itself',
  };
  return (
    <ChartCard
      title="Latency"
      description={descriptions[metric]}
      legend={<ChartLegend series={series} />}
      isLoading={isLoading}
      error={error}
      onRetry={onRetry}
      empty={!isLoading && data.every((p) => p[metric].p50 === null)}
      emptyText={
        metric === 'ttft_ms'
          ? 'No streamed requests in this window.'
          : 'No requests in this window.'
      }
      actions={
        <Segmented
          size="sm"
          aria-label="Latency measure"
          value={metric}
          onValueChange={setMetric}
          options={[
            { value: 'latency_ms', label: 'Total' },
            { value: 'ttft_ms', label: 'TTFT', title: 'Time to first token' },
            { value: 'overhead_ms', label: 'Overhead', title: 'Gateway overhead' },
          ]}
        />
      }
      table={{
        columns: [
          { key: 't', label: 'Time' },
          { key: 'p50', label: 'p50', align: 'right' },
          { key: 'p95', label: 'p95', align: 'right' },
          { key: 'p99', label: 'p99', align: 'right' },
        ],
        rows: rows.map((r) => ({
          t: formatDateTime(r.t),
          p50: formatMs(r.p50 as number | null),
          p95: formatMs(r.p95 as number | null),
          p99: formatMs(r.p99 as number | null),
        })),
      }}
    >
      <TimeChart data={rows} series={series} window={window} format={formatMs} yWidth={60} />
    </ChartCard>
  );
}

function SpendChart({
  window,
  data,
  isLoading,
  error,
  onRetry,
}: {
  window: WindowName;
  data: Array<{ t: string; cost: number }>;
  isLoading: boolean;
  error: unknown;
  onRetry: () => void;
}) {
  const series: Series[] = [{ key: 'cost', label: 'Spend', color: 'var(--chart-3)', kind: 'bar' }];
  return (
    <ChartCard
      title="Spend"
      description="₹ per interval, from the usage ledger"
      isLoading={isLoading}
      error={error}
      onRetry={onRetry}
      empty={!isLoading && data.every((d) => d.cost === 0)}
      emptyText="No spend in this window."
      table={{
        columns: [
          { key: 't', label: 'Time' },
          { key: 'cost', label: 'Spend', align: 'right' },
        ],
        rows: data.map((d) => ({ t: formatDateTime(d.t), cost: formatInr(d.cost) })),
      }}
    >
      <TimeChart data={data} series={series} window={window} format={formatInr} yWidth={64} />
    </ChartCard>
  );
}
