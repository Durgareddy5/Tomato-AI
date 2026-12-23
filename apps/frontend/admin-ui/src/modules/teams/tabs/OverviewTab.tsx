import { useQuery } from '@tanstack/react-query';
import { ArrowRight } from 'lucide-react';
import { Link } from 'react-router';
import { api } from '@/api/client';
import type { MetricsResponse, SpendResponse, TeamDetail } from '@/api/types';
import { scopeSearch } from '@/app/scope';
import { StatTile } from '@/components/domain/stat-tile';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, DescriptionList } from '@/components/ui/card';
import { ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { formatCount, formatDateTime, formatInr, formatMs, formatPercent } from '@/utils/format';
import { useBudgets } from '../api';
import { BudgetMeter } from '../BudgetMeter';

export function OverviewTab({ detail }: { detail: TeamDetail }) {
  const id = detail.team.id;
  const q = { window: '24h', team_id: id };
  const metrics = useQuery({
    queryKey: ['analytics', '/analytics/metrics', q],
    queryFn: () => api.get<MetricsResponse>('/analytics/metrics', q),
  });
  const spend = useQuery({
    queryKey: ['analytics', '/analytics/spend', { ...q, group_by: 'model' }],
    queryFn: () => api.get<SpendResponse>('/analytics/spend', { ...q, group_by: 'model' }),
  });
  const budgets = useBudgets(id);
  const m = metrics.data?.data[0];
  const activeKeys = detail.keys.filter((k) => k.status === 'active').length;
  const search = scopeSearch(id);

  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Last 24 hours" className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <StatTile
          label="Requests · 24h"
          isLoading={metrics.isPending}
          value={formatCount(m?.requests)}
        />
        <StatTile
          label="Error rate · 24h"
          isLoading={metrics.isPending}
          value={formatPercent(m?.error_rate)}
        />
        <StatTile
          label="Latency p95 · 24h"
          isLoading={metrics.isPending}
          value={formatMs(m?.latency_ms.p95)}
        />
        <StatTile
          label="Spend · 24h"
          isLoading={spend.isPending}
          value={formatInr(spend.data?.total.cost_inr)}
        />
      </section>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card className="lg:col-span-2">
          <CardHeader
            title="Budget"
            description="Spent so far in the current India (IST) day and month, from the usage ledger"
            actions={
              <Button size="xs" variant="ghost" asChild>
                <Link to={`/teams/${id}/budgets${search}`}>
                  Manage <ArrowRight />
                </Link>
              </Button>
            }
          />
          <CardBody>
            {budgets.isPending ? (
              <SkeletonRows rows={2} className="p-0" />
            ) : budgets.error ? (
              <ErrorState error={budgets.error} onRetry={() => void budgets.refetch()} />
            ) : budgets.data.data.length === 0 ? (
              <p className="text-[13px] text-muted">
                No budget: this team’s spend is not limited. Today:{' '}
                <span className="font-medium text-foreground">
                  {formatInr(budgets.data.usage.daily.spent_inr)}
                </span>
                , this month:{' '}
                <span className="font-medium text-foreground">
                  {formatInr(budgets.data.usage.monthly.spent_inr)}
                </span>
                .
              </p>
            ) : (
              <div className="flex flex-col gap-5">
                {budgets.data.data.map((b) => {
                  const used = budgets.data.usage[b.period];
                  return (
                    <div key={b.period}>
                      <p className="mb-2 text-xs font-medium tracking-wide text-muted uppercase">
                        {b.period === 'daily' ? 'Today' : 'This month'}
                      </p>
                      <div className="flex flex-col gap-3">
                        {b.limit_inr !== null && (
                          <BudgetMeter
                            kind="inr"
                            spent={used.spent_inr}
                            limit={b.limit_inr}
                            warnPct={b.warn_pct}
                          />
                        )}
                        {b.limit_tokens !== null && (
                          <BudgetMeter
                            kind="tokens"
                            spent={used.spent_tokens}
                            limit={b.limit_tokens}
                            warnPct={b.warn_pct}
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </CardBody>
        </Card>

        <Card>
          <CardHeader title="At a glance" />
          <CardBody>
            <DescriptionList
              columns={1}
              items={[
                {
                  label: 'Team id',
                  value: <code className="font-mono text-xs break-all">{id}</code>,
                },
                { label: 'Created', value: formatDateTime(detail.team.created_at) },
                {
                  label: 'API keys',
                  value: `${activeKeys} active${detail.keys.length > activeKeys ? `, ${detail.keys.length - activeKeys} revoked` : ''}`,
                },
                {
                  label: 'Blocked topics',
                  value: detail.blocked_topics.length ? detail.blocked_topics.join(', ') : 'None',
                },
              ]}
            />
            <div className="mt-4 flex flex-wrap gap-2">
              <Button size="sm" asChild>
                <Link to={`/traces${search}`}>Traces</Link>
              </Button>
              <Button size="sm" asChild>
                <Link to={`/${search}`}>Dashboard</Link>
              </Button>
            </div>
          </CardBody>
        </Card>
      </div>
    </div>
  );
}
