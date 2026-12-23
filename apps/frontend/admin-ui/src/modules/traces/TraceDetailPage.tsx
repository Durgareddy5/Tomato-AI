import { useQuery } from '@tanstack/react-query';
import { ArrowRightLeft, FlaskConical, MessagesSquare, Network } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { api, ApiError } from '@/api/client';
import { useTeams } from '@/api/queries';
import type { TraceDetail, TraceRow } from '@/api/types';
import { useScope } from '@/app/scope';
import { TraceStatusBadge } from '@/components/domain/status';
import { Waterfall, waterfallRows } from '@/components/domain/waterfall';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, DescriptionList } from '@/components/ui/card';
import { IdText } from '@/components/ui/copy-button';
import { EmptyState, ErrorState } from '@/components/ui/feedback';
import { PageSpinner } from '@/components/ui/spinner';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import {
  formatCount,
  formatDateTime,
  formatInr,
  formatMs,
  formatPercent,
  shortId,
} from '@/utils/format';

export function TraceDetailPage() {
  const { requestId = '' } = useParams();
  const scope = useScope();
  const trace = useQuery({
    queryKey: ['trace', requestId],
    queryFn: () => api.get<TraceDetail>(`/traces/${encodeURIComponent(requestId)}`),
  });

  const crumbs = [{ label: 'Traces', to: '/traces' }, { label: shortId(requestId, 12, 4) }];

  if (trace.isPending) {
    return (
      <>
        <PageHeader title="Request" breadcrumbs={crumbs} />
        <PageSpinner />
      </>
    );
  }
  if (trace.error) {
    const missing = trace.error instanceof ApiError && trace.error.status === 404;
    return (
      <>
        <PageHeader title="Request" breadcrumbs={crumbs} />
        <Card>
          {missing ? (
            <EmptyState
              title="No request with this id"
              description="Traces are kept 30 days, and you see only your teams’ requests."
              action={
                <Button asChild size="sm">
                  <Link to={`/traces${scope.search}`}>Back to traces</Link>
                </Button>
              }
            />
          ) : (
            <ErrorState error={trace.error} onRetry={() => void trace.refetch()} />
          )}
        </Card>
      </>
    );
  }

  const { trace: t, attempts, trace_requests, spans } = trace.data;
  const link = (id: string) => `/traces/${encodeURIComponent(id)}${scope.search}`;
  const rows = waterfallRows(trace_requests, spans, link, t.request_id);
  const tokens =
    t.prompt_tokens === null && t.completion_tokens === null
      ? null
      : (t.prompt_tokens ?? 0) + (t.completion_tokens ?? 0);

  return (
    <>
      <PageHeader
        documentTitle={`Request ${shortId(t.request_id, 12, 4)}`}
        breadcrumbs={crumbs}
        title={
          <span className="flex flex-wrap items-center gap-3">
            <span className="font-mono text-lg sm:text-xl">{shortId(t.request_id, 14, 6)}</span>
            <TraceStatusBadge status={t.status} code={t.error_code} />
          </span>
        }
        description={`${formatDateTime(t.created_at)} · HTTP ${t.http_status}${t.error_code ? ` · ${t.error_code}` : ''}`}
        actions={
          <>
            {t.session_id && t.team_id && (
              <Button size="sm" asChild>
                <Link
                  to={`/conversations/${t.team_id}/${encodeURIComponent(t.session_id)}${scope.search}`}
                >
                  <MessagesSquare /> Conversation
                </Link>
              </Button>
            )}
            {trace_requests.length > 1 && (
              <Button size="sm" asChild>
                <Link to={`/traces?${withTrace(scope.search, t.trace_id)}`}>
                  <Network /> {trace_requests.length} requests in trace
                </Link>
              </Button>
            )}
          </>
        }
      />

      <Card className="mb-4">
        <CardBody>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-3 lg:grid-cols-6">
            <Metric label="Model" value={t.model ?? '—'} sub={t.provider ?? undefined} />
            <Metric
              label="Latency"
              value={formatMs(t.latency_ms)}
              sub={t.ttft_ms !== null ? `TTFT ${formatMs(t.ttft_ms)}` : undefined}
            />
            <Metric
              label="Gateway overhead"
              value={formatMs(t.overhead_ms)}
              sub={t.provider_ms !== null ? `provider ${formatMs(t.provider_ms)}` : undefined}
            />
            <Metric
              label="Tokens"
              value={tokens === null ? '—' : formatCount(tokens)}
              sub={
                tokens === null
                  ? undefined
                  : `${formatCount(t.prompt_tokens)} in · ${formatCount(t.completion_tokens)} out${t.usage_estimated ? ' · estimated' : ''}`
              }
            />
            <Metric label="Cost" value={formatInr(t.cost_inr)} sub="from the usage ledger" />
            <Metric
              label="Attempts"
              value={String(t.attempt_count)}
              sub={t.fallback_used ? 'fallback used' : t.stream ? 'streamed' : undefined}
            />
          </dl>
        </CardBody>
      </Card>

      <div className="grid gap-4 xl:grid-cols-3">
        <div className="flex min-w-0 flex-col gap-4 xl:col-span-2">
          {rows.length > 1 && (
            <Card>
              <CardHeader
                title="Trace waterfall"
                description="Every request and agent step that shares this trace id"
              />
              <CardBody>
                <Waterfall rows={rows} />
              </CardBody>
            </Card>
          )}

          <Card>
            <CardHeader
              title="Where the time went"
              description="Gateway stages, in order. Indented stages are part of the one above."
            />
            <CardBody>
              <Stages timings={t.timings} latency={t.latency_ms} />
            </CardBody>
          </Card>

          <Card className="overflow-hidden">
            <CardHeader
              title="Provider attempts"
              description="Each call the failover loop made, and why the next one was tried"
            />
            {attempts.length === 0 ? (
              <p className="px-5 py-6 text-[13px] text-muted">
                No provider was called (answered from the cache, or refused before routing).
              </p>
            ) : (
              <Table>
                <THead>
                  <tr>
                    <TH>#</TH>
                    <TH>Model</TH>
                    <TH>Outcome</TH>
                    <TH align="right">HTTP</TH>
                    <TH align="right">Duration</TH>
                    <TH align="right">Retry after</TH>
                  </tr>
                </THead>
                <tbody>
                  {attempts.map((a) => (
                    <TR key={a.attempt_no}>
                      <TD className="tabular text-muted">{a.attempt_no}</TD>
                      <TD>
                        <span className="block">{a.model}</span>
                        <span className="block text-xs text-muted">{a.provider}</span>
                      </TD>
                      <TD>
                        <span className="flex items-center gap-1.5">
                          <Badge tone={a.outcome === 'ok' ? 'success' : 'danger'}>
                            {a.outcome}
                          </Badge>
                          {a.retry && <Badge>retry</Badge>}
                        </span>
                      </TD>
                      <TD align="right">{a.http_status ?? '—'}</TD>
                      <TD align="right">{formatMs(a.duration_ms)}</TD>
                      <TD align="right">
                        {a.retry_after_ms !== null ? formatMs(a.retry_after_ms) : '—'}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>

          <Previews t={t} />
        </div>

        <div className="flex min-w-0 flex-col gap-4">
          <Card>
            <CardHeader title="Request" />
            <CardBody>
              <DescriptionList
                columns={1}
                items={[
                  { label: 'Request id', value: <IdText value={t.request_id} /> },
                  {
                    label: 'Trace id',
                    value: <IdText value={t.trace_id} display={shortId(t.trace_id, 12, 6)} />,
                  },
                  {
                    label: 'Session',
                    value: t.session_id ? <IdText value={t.session_id} /> : '—',
                  },
                  {
                    label: 'Client request id',
                    value: t.client_request_id ? <IdText value={t.client_request_id} /> : '—',
                    hidden: !t.client_request_id,
                  },
                  { label: 'Team', value: <TeamName id={t.team_id} /> },
                  {
                    label: 'API key',
                    value: t.key_prefix ? (
                      <code className="font-mono text-xs">{t.key_prefix}…</code>
                    ) : (
                      '—'
                    ),
                  },
                  { label: 'Route', value: t.route ?? '—' },
                  {
                    label: 'Finish reason',
                    value: t.finish_reason ?? '—',
                    hidden: !t.finish_reason,
                  },
                  {
                    label: 'Output cap',
                    value: `${formatCount(t.max_tokens)} tokens${t.max_tokens_source ? ` (${t.max_tokens_source})` : ''}`,
                    hidden: t.max_tokens === null,
                  },
                  {
                    label: 'Chaos',
                    value: (t.chaos ?? []).join(', '),
                    hidden: !t.chaos?.length,
                  },
                ]}
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Routing" />
            <CardBody className="flex flex-col gap-3 text-[13px]">
              <DescriptionList
                columns={1}
                items={[
                  { label: 'Asked for', value: t.requested_model ?? '—' },
                  {
                    label: 'Served by',
                    value: (
                      <span className="flex flex-wrap items-center gap-1.5">
                        {t.model ?? '—'}
                        {t.fallback_used && (
                          <Badge tone="warning" icon={<ArrowRightLeft />}>
                            Fallback
                          </Badge>
                        )}
                        {t.pinned && <Badge>Pinned</Badge>}
                      </span>
                    ),
                  },
                  {
                    label: 'Decision',
                    value: t.routing_reason ? (
                      <ul className="flex flex-col gap-0.5 font-mono text-xs text-muted">
                        {t.routing_reason.split('; ').map((part, i) => (
                          <li key={i} className="break-all">
                            {part}
                          </li>
                        ))}
                      </ul>
                    ) : (
                      '—'
                    ),
                  },
                ]}
              />
              {t.skipped.length > 0 && (
                <div>
                  <p className="text-xs text-muted">Skipped</p>
                  <ul className="mt-1 flex flex-col gap-1">
                    {t.skipped.map((s, i) => (
                      <li key={i} className="flex items-center justify-between gap-2">
                        <span className="truncate">{s.model}</span>
                        <Badge>{s.reason.replace(/_/g, ' ')}</Badge>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Guardrails" />
            <CardBody>
              <DescriptionList
                columns={1}
                items={[
                  {
                    label: 'PII',
                    value: t.pii_mode
                      ? `${t.pii_mode}${t.pii_applied && t.pii_applied !== 'none' ? ` · ${t.pii_applied} applied` : ' · none found'}`
                      : '—',
                  },
                  {
                    label: 'PII types',
                    value: (t.pii_types ?? []).join(', '),
                    hidden: !t.pii_types?.length,
                  },
                  {
                    label: 'Restored values',
                    value: formatCount(t.pii_restored),
                    hidden: !t.pii_restored,
                  },
                  {
                    label: 'Blocked topic',
                    value: <Badge tone="info">{t.blocked_topic}</Badge>,
                    hidden: !t.blocked_topic,
                  },
                  {
                    label: 'Topic check',
                    value: `${t.topic_check}${t.topic_similarity !== null ? ` · similarity ${t.topic_similarity.toFixed(3)}` : ''}`,
                    hidden: !t.topic_check,
                  },
                  {
                    label: 'JSON schema',
                    value:
                      t.schema_valid === null
                        ? '—'
                        : `${t.schema_valid ? 'valid' : 'invalid'}${t.repair_used ? ' · repaired once' : ''}`,
                    hidden: t.schema_valid === null,
                  },
                ]}
              />
            </CardBody>
          </Card>

          <Card>
            <CardHeader title="Semantic cache" />
            <CardBody>
              <DescriptionList
                columns={1}
                items={[
                  {
                    label: 'Decision',
                    value: t.cache_decision ? (
                      <span className="flex items-center gap-1.5">
                        <Badge tone={t.cache_decision === 'hit' ? 'success' : 'neutral'}>
                          {t.cache_decision}
                        </Badge>
                        {t.cache_layer && <span className="text-muted">{t.cache_layer}</span>}
                      </span>
                    ) : (
                      '—'
                    ),
                  },
                  { label: 'Reason', value: t.cache_reason ?? '—', hidden: !t.cache_reason },
                  {
                    label: 'Similarity',
                    value: t.cache_similarity?.toFixed(3) ?? '—',
                    hidden: t.cache_similarity === null,
                  },
                  {
                    label: 'Semantic lookup',
                    value: t.cache_semantic ?? '—',
                    hidden: !t.cache_semantic,
                  },
                  {
                    label: 'Stored',
                    value: `${t.cache_write}${t.cache_write_reason ? ` · ${t.cache_write_reason}` : ''}`,
                    hidden: !t.cache_write,
                  },
                  {
                    label: 'Embedding',
                    value: `${formatCount(t.embedding_tokens)} tokens · ${formatInr(t.embedding_cost_inr)}`,
                    hidden: !t.embedding_tokens,
                  },
                ]}
              />
            </CardBody>
          </Card>

          {t.prompt_name && (
            <Card>
              <CardHeader title="Registry prompt" />
              <CardBody className="flex items-center justify-between gap-3">
                <div className="min-w-0 text-[13px]">
                  <p className="truncate font-medium">{t.prompt_name}</p>
                  <p className="text-muted">
                    v{t.prompt_version}
                    {t.prompt_label ? ` · label ${t.prompt_label}` : ''}
                  </p>
                </div>
                {t.team_id && (
                  <Button size="sm" asChild>
                    <Link
                      to={`/prompts/${encodeURIComponent(t.prompt_name)}?team=${t.team_id}${t.prompt_version ? `&version=${t.prompt_version}` : ''}`}
                    >
                      <FlaskConical /> Open
                    </Link>
                  </Button>
                )}
              </CardBody>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}

function Metric({ label, value, sub }: { label: string; value: ReactNode; sub?: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="tabular mt-0.5 truncate text-base font-semibold">{value}</dd>
      {sub && <dd className="truncate text-xs text-muted">{sub}</dd>}
    </div>
  );
}

function TeamName({ id }: { id: string | null }) {
  const teams = useTeams();
  if (!id) return <>—</>;
  const name = teams.data?.find((t) => t.id === id)?.name;
  return (
    <Link to={`/teams/${id}?team=${id}`} className="hover:underline">
      {name ?? shortId(id, 8, 4)}
    </Link>
  );
}

/** Gateway stages in pipeline order (§10.1); a nested stage is part of its parent's time. */
const STAGES: Array<{ key: string; label: string; nested?: boolean }> = [
  { key: 'validate', label: 'Validate request' },
  { key: 'auth', label: 'Authenticate key' },
  { key: 'admit', label: 'RPM check and budget read' },
  { key: 'prompt', label: 'Render registry prompt' },
  { key: 'guardrails_in', label: 'Input guardrails' },
  { key: 'cache', label: 'Cache lookup' },
  { key: 'cache_exact', label: 'Exact match', nested: true },
  { key: 'cache_search', label: 'Semantic search', nested: true },
  { key: 'embed', label: 'Embedding (inside guardrails or cache)', nested: true },
  { key: 'routing', label: 'Routing' },
  { key: 'failover', label: 'Provider calls (failover loop)' },
  { key: 'provider', label: 'Answering provider', nested: true },
  { key: 'provider_ttft', label: 'Until first token', nested: true },
  { key: 'guardrails_out', label: 'Output guardrails' },
];

function Stages({ timings, latency }: { timings: Record<string, number>; latency: number }) {
  const known = new Set([...STAGES.map((s) => s.key), 'overhead']);
  const extra = Object.keys(timings)
    .filter((k) => !known.has(k))
    .map((k) => ({ key: k, label: k.replace(/_/g, ' ') }));
  const shown = [...STAGES, ...extra].filter((s) => typeof timings[s.key] === 'number');
  if (shown.length === 0) {
    return (
      <p className="text-[13px] text-muted">No stage timings were recorded for this request.</p>
    );
  }
  const scale = Math.max(latency, ...shown.map((s) => timings[s.key]!), 1);
  return (
    <div>
      <ul className="flex flex-col gap-2">
        {shown.map((s) => {
          const v = timings[s.key]!;
          const nested = 'nested' in s && s.nested;
          return (
            <li
              key={s.key}
              className="grid grid-cols-[minmax(0,1fr)_5rem] items-center gap-3 sm:grid-cols-[14rem_minmax(0,1fr)_5rem]"
            >
              <span
                className={nested ? 'truncate pl-4 text-[13px] text-muted' : 'truncate text-[13px]'}
              >
                {s.label}
              </span>
              <span className="hidden h-2 overflow-hidden rounded-full bg-surface-2 sm:block">
                <span
                  className="block h-full rounded-full"
                  style={{
                    width: `${Math.max((v / scale) * 100, 0.8)}%`,
                    background: nested ? 'var(--chart-axis)' : 'var(--chart-1)',
                  }}
                />
              </span>
              <span className="tabular text-right text-[13px]">{formatMs(v)}</span>
            </li>
          );
        })}
      </ul>
      {typeof timings['overhead'] === 'number' && (
        <p className="mt-4 border-t border-border pt-3 text-[13px] text-muted">
          Gateway overhead{' '}
          <span className="tabular font-medium text-foreground">
            {formatMs(timings['overhead'])}
          </span>{' '}
          of {formatMs(latency)} total ({formatPercent(timings['overhead'] / Math.max(latency, 1))})
        </p>
      )}
    </div>
  );
}

function Previews({ t }: { t: TraceRow }) {
  if (!t.prompt_preview && !t.response_preview) return null;
  return (
    <Card>
      <CardHeader
        title="Content preview"
        description="Sampled, first 500 characters, with personal data already tokenized"
      />
      <CardBody className="grid gap-4 md:grid-cols-2">
        {[
          { label: 'Prompt', text: t.prompt_preview },
          { label: 'Response', text: t.response_preview },
        ].map((p) => (
          <div key={p.label} className="min-w-0">
            <p className="mb-1.5 text-xs text-muted">{p.label}</p>
            <pre className="scrollbar-thin max-h-64 overflow-auto rounded-lg border border-border bg-surface-2 p-3 font-mono text-xs leading-relaxed break-words whitespace-pre-wrap">
              {p.text ?? '—'}
            </pre>
          </div>
        ))}
      </CardBody>
    </Card>
  );
}

function withTrace(search: string, traceId: string): string {
  const p = new URLSearchParams(search);
  p.set('trace_id', traceId);
  return p.toString();
}
