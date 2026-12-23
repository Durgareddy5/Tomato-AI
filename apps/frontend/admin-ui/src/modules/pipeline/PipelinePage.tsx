import { useQuery } from '@tanstack/react-query';
import { ArrowRight, Database, Radio, ServerCog, TriangleAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { Navigate } from 'react-router';
import { api } from '@/api/client';
import type { PipelineResponse, StreamHealth } from '@/api/types';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { StatusDot } from '@/components/ui/badge';
import { Card, CardBody, CardHeader, DescriptionList } from '@/components/ui/card';
import { Callout, ErrorState } from '@/components/ui/feedback';
import { PageSpinner } from '@/components/ui/spinner';
import { useAccess } from '@/modules/auth/useMe';
import { formatCount, formatMs, formatTime } from '@/utils/format';

/** §10.3: what each loss counter means. */
const LOSSES: Record<string, string> = {
  gateway_dropped:
    'Dropped by a gateway buffer while Redis was down, or still buffered at shutdown',
  worker_dropped: 'Skipped by the worker (older than retention)',
  worker_dead_lettered: 'Moved to the dead-letter stream',
};

export function PipelinePage() {
  const access = useAccess();
  const health = useQuery({
    queryKey: ['pipeline'],
    queryFn: () => api.get<PipelineResponse>('/analytics/pipeline'),
    refetchInterval: 5_000,
    enabled: access.isPlatformAdmin,
  });
  if (!access.isPlatformAdmin) return <Navigate to="/" replace />;

  return (
    <>
      <PageHeader
        title="Pipeline"
        description="Gateway → Redis streams → workers → Postgres. Traces and billing never block a request; this shows how far behind the database is."
        actions={
          health.data && (
            <StatusDot tone={health.isError ? 'danger' : 'success'} pulse={!health.isError}>
              <span className="text-xs text-muted">
                Live · {formatTime(new Date(health.dataUpdatedAt).toISOString())}
              </span>
            </StatusDot>
          )
        }
      />
      {health.isPending ? (
        <PageSpinner />
      ) : health.error && !health.data ? (
        <Card>
          <ErrorState error={health.error} onRetry={() => void health.refetch()} />
        </Card>
      ) : (
        <PipelineView h={health.data!} />
      )}
    </>
  );
}

function PipelineView({ h }: { h: PipelineResponse }) {
  return (
    <div className="flex flex-col gap-4">
      {h.status === 'ok' ? (
        <Callout tone="success" title="Up to date">
          The database is {formatMs(h.data_delayed_ms ?? 0)} behind the gateways.
        </Callout>
      ) : h.status === 'delayed' ? (
        <Callout
          tone="warning"
          icon={<TriangleAlert />}
          title={`Data delayed by ${formatMs(h.data_delayed_ms)}`}
        >
          Dashboards miss the newest requests until the workers catch up. Nothing is lost: entries
          wait in the stream.
        </Callout>
      ) : (
        <Callout tone="danger" icon={<TriangleAlert />} title="Redis is unreachable">
          Gateways buffer traces in memory meanwhile. Teams with a budget are refused (503
          budget_unavailable) until Redis is back; teams without one keep working.
        </Callout>
      )}

      <div className="grid gap-4 lg:grid-cols-[1fr_auto_1fr_auto_1fr] lg:items-stretch">
        <Stage
          icon={<Radio />}
          title="Gateways"
          text="Publish one event per request, without waiting."
        />
        <Arrow />
        <Card className="flex flex-col">
          <CardHeader title="Redis streams" description="Entries not yet in Postgres" />
          <CardBody className="flex flex-col gap-4">
            {h.streams ? (
              <>
                <StreamStats s={h.streams.traces} label="Traces" />
                <StreamStats s={h.streams.usage} label="Usage (billing)" />
              </>
            ) : (
              <p className="text-[13px] text-muted">Not readable while Redis is down.</p>
            )}
          </CardBody>
        </Card>
        <Arrow />
        <Card className="flex flex-col">
          <CardHeader title="Postgres" description="What the dashboards read" />
          <CardBody>
            <DescriptionList
              columns={1}
              items={[
                {
                  label: 'Newest trace',
                  value: <RelativeTime iso={h.postgres.last_trace_at} />,
                },
                {
                  label: 'Throughput',
                  value: `${h.postgres.traces_per_second} requests/s (last 5 minutes)`,
                },
              ]}
            />
          </CardBody>
        </Card>
      </div>

      {h.losses && (
        <Card>
          <CardHeader
            title="Traces lost on the way"
            description="Running totals since the counters were created"
          />
          <CardBody>
            <ul className="grid gap-3 sm:grid-cols-3">
              {Object.entries(h.losses).map(([k, n]) => (
                <li key={k} className="rounded-lg border border-border p-3">
                  <p
                    className={`tabular text-xl font-semibold ${n > 0 ? 'text-warning-foreground' : ''}`}
                  >
                    {formatCount(n)}
                  </p>
                  <p className="mt-0.5 font-mono text-xs">{k}</p>
                  <p className="mt-1 text-xs text-muted">{LOSSES[k] ?? ''}</p>
                </li>
              ))}
            </ul>
          </CardBody>
        </Card>
      )}
    </div>
  );
}

function Stage({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <Card className="flex flex-col justify-center p-5">
      <span className="mb-2 flex size-9 items-center justify-center rounded-lg bg-surface-2 text-muted [&_svg]:size-5">
        {icon}
      </span>
      <p className="text-sm font-semibold">{title}</p>
      <p className="mt-1 text-[13px] text-muted">{text}</p>
    </Card>
  );
}

const Arrow = () => (
  <div className="hidden items-center justify-center text-subtle lg:flex" aria-hidden>
    <ArrowRight className="size-5" />
  </div>
);

function StreamStats({ s, label }: { s: StreamHealth; label: string }) {
  const group = s.groups[0];
  return (
    <div className="rounded-lg border border-border p-3">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-[13px] font-medium">
          <Database className="size-3.5 text-muted" /> {label}
        </p>
        <code className="font-mono text-[11px] text-subtle">{s.stream}</code>
      </div>
      <dl className="mt-2 grid grid-cols-3 gap-2 text-xs">
        <div>
          <dt className="text-subtle">Waiting</dt>
          <dd className="tabular font-medium">{formatCount(s.length)}</dd>
        </div>
        <div>
          <dt className="text-subtle">Oldest</dt>
          <dd className="tabular font-medium">
            {s.oldest_age_ms === null ? '—' : formatMs(s.oldest_age_ms)}
          </dd>
        </div>
        <div>
          <dt className="text-subtle">Dead letters</dt>
          <dd
            className={`tabular font-medium ${s.dead_letters > 0 ? 'text-warning-foreground' : ''}`}
          >
            {formatCount(s.dead_letters)}
          </dd>
        </div>
      </dl>
      {group ? (
        <p className="mt-2 flex items-center gap-1.5 text-xs text-muted">
          <ServerCog className="size-3.5" /> {group.name}: {pluralConsumers(group.consumers)},{' '}
          {formatCount(group.pending)} read but not yet committed
        </p>
      ) : (
        <p className="mt-2 text-xs text-warning-foreground">
          No consumer group yet: no worker has read this stream.
        </p>
      )}
    </div>
  );
}

const pluralConsumers = (n: number) => `${n} ${n === 1 ? 'consumer' : 'consumers'}`;
