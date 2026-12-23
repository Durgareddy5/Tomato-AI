import { useQuery } from '@tanstack/react-query';
import { Check, Minus, PlugZap, TriangleAlert } from 'lucide-react';
import { api } from '@/api/client';
import { useModels } from '@/api/queries';
import type { LiveModel, LiveProviders, ModelInfo, ProvidersResponse } from '@/api/types';
import { useScope } from '@/app/scope';
import { BREAKER_META, BreakerBadge } from '@/components/domain/status';
import { PageHeader, WindowPicker } from '@/components/layout/page-header';
import { Badge, StatusDot } from '@/components/ui/badge';
import { Card, CardHeader } from '@/components/ui/card';
import { Callout, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tooltip } from '@/components/ui/tooltip';
import { cn } from '@/utils/cn';
import { formatCount, formatMs, formatPercent, formatTime, usdToInr } from '@/utils/format';

const LIVE_MS = 5_000;

export function ProvidersPage() {
  const scope = useScope();
  const live = useQuery({
    queryKey: ['providers-live'],
    queryFn: () => api.get<LiveProviders>('/providers/live'),
    // Polling pauses while the tab is hidden (React Query's default).
    refetchInterval: LIVE_MS,
  });
  const stats = useQuery({
    queryKey: ['analytics', '/analytics/providers', scope.window, scope.teamId],
    queryFn: () =>
      api.get<ProvidersResponse>('/analytics/providers', {
        window: scope.window,
        team_id: scope.teamId ?? undefined,
      }),
  });
  const models = useModels();

  const liveRows = live.data?.data ?? [];
  const unhealthy = liveRows.filter((m) => m.configured && m.state !== 'closed');

  return (
    <>
      <PageHeader
        title="Providers"
        description="Circuit breakers per model, refreshed every 5 seconds, plus call health and today’s prices."
      />

      {live.data?.redis === 'unreachable' && (
        <Callout
          tone="warning"
          icon={<TriangleAlert />}
          className="mb-4"
          title="Breaker state unavailable"
        >
          Redis did not answer. Each gateway falls back to its own in-memory breakers, which this
          page cannot read.
        </Callout>
      )}

      <Card className="mb-4">
        <CardHeader
          title="Live circuit breakers"
          description={
            unhealthy.length === 0
              ? 'Every configured model is taking traffic.'
              : `${unhealthy.length} of ${liveRows.filter((m) => m.configured).length} configured models are not taking normal traffic.`
          }
          actions={
            live.data && (
              <StatusDot tone={live.isError ? 'danger' : 'success'} pulse={!live.isError}>
                <span className="text-xs text-muted">
                  {live.isError ? 'Not updating' : `Live · ${formatTime(live.data.at)}`}
                </span>
              </StatusDot>
            )
          }
        />
        {live.isPending ? (
          <SkeletonRows rows={3} />
        ) : live.error && !live.data ? (
          <ErrorState error={live.error} onRetry={() => void live.refetch()} />
        ) : (
          <ul className="grid gap-3 p-4 sm:grid-cols-2 sm:p-5 xl:grid-cols-3">
            {liveRows.map((m) => (
              <li key={`${m.provider}/${m.model}`}>
                <BreakerCard m={m} />
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card className="mb-4 overflow-hidden">
        <CardHeader
          title="Call health"
          description={`Real provider calls in the window${scope.teamName ? ` for ${scope.teamName}` : ''}. Chaos-injected failures are not counted against a model.`}
          actions={<WindowPicker />}
        />
        {stats.isPending ? (
          <SkeletonRows rows={4} />
        ) : stats.error ? (
          <ErrorState error={stats.error} onRetry={() => void stats.refetch()} />
        ) : stats.data.data.length === 0 ? (
          <p className="px-5 py-10 text-center text-[13px] text-muted">
            No provider calls in this window.
          </p>
        ) : (
          <Table>
            <THead>
              <tr>
                <TH>Model</TH>
                <TH align="right">Attempts</TH>
                <TH align="right">Calls</TH>
                <TH align="right">Failed</TH>
                <TH align="right">Error rate</TH>
                <TH align="right">p50 (ok)</TH>
                <TH align="right">p95 (ok)</TH>
                <TH align="right">Rescued</TH>
                <TH>Not called</TH>
              </tr>
            </THead>
            <tbody>
              {stats.data.data.map((p) => {
                const skipped = Object.entries(p.not_called).filter(([, n]) => n > 0);
                return (
                  <TR key={`${p.provider}/${p.model}`}>
                    <TD>
                      <span className="block font-medium">{p.model}</span>
                      <span className="block text-xs text-muted">{p.provider}</span>
                    </TD>
                    <TD align="right">{formatCount(p.attempts)}</TD>
                    <TD align="right">{formatCount(p.calls)}</TD>
                    <TD align="right">{formatCount(p.failed)}</TD>
                    <TD
                      align="right"
                      className={(p.error_rate ?? 0) >= 0.2 ? 'text-danger-foreground' : undefined}
                    >
                      {formatPercent(p.error_rate)}
                    </TD>
                    <TD align="right">{formatMs(p.ok_latency_ms.p50)}</TD>
                    <TD align="right">{formatMs(p.ok_latency_ms.p95)}</TD>
                    <TD align="right">{formatCount(p.rescued)}</TD>
                    <TD>
                      {skipped.length === 0 ? (
                        <span className="text-subtle">—</span>
                      ) : (
                        <span className="flex gap-1">
                          {skipped.map(([k, n]) => (
                            <Badge key={k}>
                              {k.replace(/_/g, ' ')} {formatCount(n)}
                            </Badge>
                          ))}
                        </span>
                      )}
                    </TD>
                  </TR>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>

      <Card className="overflow-hidden">
        <CardHeader
          title="Model catalog"
          description="What the router can choose from. Prices per 1M tokens, as configured in provider_pricing."
        />
        {models.isPending ? (
          <SkeletonRows rows={5} />
        ) : models.error ? (
          <ErrorState error={models.error} onRetry={() => void models.refetch()} />
        ) : (
          <Table>
            <THead>
              <tr>
                <TH>Model</TH>
                <TH>Tier</TH>
                <TH align="right">Context</TH>
                <TH align="center">Tools</TH>
                <TH align="center">JSON schema</TH>
                <TH align="center">Reasoning</TH>
                <TH align="right">Input</TH>
                <TH align="right">Output</TH>
                <TH align="right">Timeouts</TH>
              </tr>
            </THead>
            <tbody>
              {models.data.map((m) => (
                <CatalogRow key={`${m.provider}/${m.id}`} m={m} />
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </>
  );
}

function BreakerCard({ m }: { m: LiveModel }) {
  const failRate = m.window.requests > 0 ? m.window.failures / m.window.requests : null;
  return (
    <div
      className={cn(
        'flex h-full flex-col gap-3 rounded-lg border p-3.5',
        !m.configured
          ? 'border-dashed border-border bg-surface-2/40'
          : m.state === 'open'
            ? 'border-danger/30 bg-danger-soft/40'
            : m.state === 'half_open'
              ? 'border-warning/30 bg-warning-soft/40'
              : 'border-border',
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="truncate text-[13px] font-medium">{m.model}</p>
          <p className="text-xs text-muted">{m.provider}</p>
        </div>
        {m.configured ? (
          <Tooltip content={BREAKER_META[m.state].hint}>
            <span tabIndex={0} className="inline-flex rounded-md">
              <BreakerBadge state={m.state} />
            </span>
          </Tooltip>
        ) : (
          <Badge icon={<PlugZap />} title="No API key is configured for this provider">
            Not configured
          </Badge>
        )}
      </div>
      {m.configured && (
        <dl className="grid grid-cols-3 gap-2 text-xs">
          <div>
            <dt className="text-subtle">Last 30 s</dt>
            <dd className="tabular font-medium">{formatCount(m.window.requests)} req</dd>
          </div>
          <div>
            <dt className="text-subtle">Failing</dt>
            <dd className="tabular font-medium">{formatPercent(failRate, 0)}</dd>
          </div>
          <div>
            <dt className="text-subtle">In a row</dt>
            <dd className="tabular font-medium">{formatCount(m.consecutive_failures)}</dd>
          </div>
        </dl>
      )}
      {(m.probe_in_ms !== null || m.rate_limited_for_ms !== null) && (
        <div className="flex flex-col gap-1 text-xs">
          {m.probe_in_ms !== null && (
            <p className="text-danger-foreground">Next probe in {formatMs(m.probe_in_ms)}</p>
          )}
          {m.rate_limited_for_ms !== null && (
            <p className="text-warning-foreground">
              Provider 429: skipped for {formatMs(m.rate_limited_for_ms)}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

function CatalogRow({ m }: { m: ModelInfo }) {
  const yes = (v: boolean, label: string) =>
    v ? (
      <Check className="mx-auto size-4 text-success" aria-label={`${label}: yes`} />
    ) : (
      <Minus className="mx-auto size-4 text-subtle" aria-label={`${label}: no`} />
    );
  const price = (usd: string | undefined) => {
    if (!m.price || usd === undefined) return '—';
    const inr = usdToInr(usd, m.price.usd_inr_rate);
    return (
      <span title={`₹${inr.toFixed(2)} at ₹${m.price.usd_inr_rate}/USD`}>
        ${Number(usd)}
        <span className="ml-1 text-xs text-muted">₹{inr.toFixed(inr < 10 ? 2 : 0)}</span>
      </span>
    );
  };
  return (
    <TR>
      <TD>
        <span className="flex items-center gap-1.5">
          <span className="font-medium">{m.id}</span>
          {m.preview && <Badge tone="info">Preview</Badge>}
          {!m.configured && <Badge>No key</Badge>}
        </span>
        <span className="block text-xs text-muted">{m.provider}</span>
      </TD>
      <TD className="capitalize">{m.tier}</TD>
      <TD align="right">{formatCount(m.context_window)}</TD>
      <TD align="center">{yes(m.capabilities.tools, 'Tools')}</TD>
      <TD align="center">{yes(m.capabilities.json_schema, 'JSON schema')}</TD>
      <TD align="center">{yes(m.capabilities.reasoning, 'Reasoning')}</TD>
      <TD align="right">{price(m.price?.input_per_1m)}</TD>
      <TD align="right">{price(m.price?.output_per_1m)}</TD>
      <TD align="right" className="text-xs text-muted">
        {formatMs(m.timeouts.first_token_ms)} / {formatMs(m.timeouts.total_ms)}
      </TD>
    </TR>
  );
}
