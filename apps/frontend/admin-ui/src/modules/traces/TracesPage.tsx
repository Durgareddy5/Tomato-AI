import { useInfiniteQuery } from '@tanstack/react-query';
import { ArrowRightLeft, Search, X } from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '@/api/client';
import { useModels } from '@/api/queries';
import {
  TRACE_STATUSES,
  type TraceStatus,
  type TracesResponse,
  type TraceSummary,
} from '@/api/types';
import { useScope } from '@/app/scope';
import { TRACE_STATUS_META, TraceStatusBadge } from '@/components/domain/status';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader, WindowPicker } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Input } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tooltip } from '@/components/ui/tooltip';
import { formatCount, formatInr, formatMs, formatTime, shortId } from '@/utils/format';

const FILTER_KEYS = [
  'status',
  'model',
  'route',
  'session_id',
  'trace_id',
  'min_latency_ms',
] as const;
type FilterKey = (typeof FILTER_KEYS)[number];

const LATENCY_OPTIONS = [
  { value: 'any', label: 'Any latency' },
  { value: '1000', label: 'Slower than 1 s' },
  { value: '3000', label: 'Slower than 3 s' },
  { value: '10000', label: 'Slower than 10 s' },
] as const;

const TRACE_ID = /^[0-9a-f]{32}$/;

export function TracesPage() {
  const scope = useScope();
  const navigate = useNavigate();
  const [params, setParams] = useSearchParams();
  const models = useModels();

  const filters = Object.fromEntries(
    FILTER_KEYS.map((k) => [k, params.get(k) ?? undefined]),
  ) as Record<FilterKey, string | undefined>;
  const active = FILTER_KEYS.filter((k) => filters[k]);

  const setFilter = (key: FilterKey, value: string | undefined) => {
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (value) next.set(key, value);
        else next.delete(key);
        return next;
      },
      { replace: true },
    );
  };
  const clearAll = () =>
    setParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        FILTER_KEYS.forEach((k) => next.delete(k));
        return next;
      },
      { replace: true },
    );

  const query = {
    window: scope.window,
    team_id: scope.teamId ?? undefined,
    limit: 50,
    ...filters,
  };

  const traces = useInfiniteQuery({
    queryKey: ['traces', query],
    queryFn: ({ pageParam }) =>
      api.get<TracesResponse>('/traces', { ...query, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = traces.data?.pages.flatMap((p) => p.data) ?? [];

  const [search, setSearch] = useState('');

  const onSearch = (e: FormEvent) => {
    e.preventDefault();
    const s = search.trim();
    if (!s) return;
    if (TRACE_ID.test(s)) setFilter('trace_id', s);
    else if (s.startsWith('req_')) navigate(`/traces/${encodeURIComponent(s)}${scope.search}`);
    else setFilter('session_id', s);
    // The value now shows as a filter chip.
    setSearch('');
  };

  const detail = (r: TraceSummary) => `/traces/${encodeURIComponent(r.request_id)}${scope.search}`;

  return (
    <>
      <PageHeader
        title="Traces"
        description="Every request through the gateway, newest first. Kept 30 days."
        actions={<WindowPicker />}
      />

      <Card className="mb-4 p-3 sm:p-4">
        <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
          <form onSubmit={onSearch} className="relative min-w-0 lg:w-80" role="search">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-subtle" />
            <Input
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Request id, trace id or session id"
              aria-label="Find by request id, trace id or session id"
              className="pl-9"
            />
          </form>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:flex lg:flex-1">
            <Select
              aria-label="Status"
              size="md"
              value={filters.status ?? 'all'}
              onValueChange={(v) => setFilter('status', v === 'all' ? undefined : v)}
              options={[
                { value: 'all', label: 'All statuses' },
                ...TRACE_STATUSES.map((s) => ({ value: s, label: TRACE_STATUS_META[s].label })),
              ]}
              className="lg:w-44"
            />
            <Select
              aria-label="Model"
              value={filters.model ?? 'all'}
              onValueChange={(v) => setFilter('model', v === 'all' ? undefined : v)}
              options={[
                { value: 'all', label: 'All models' },
                ...(models.data ?? [])
                  .filter((m) => m.provider !== 'mock')
                  .map((m) => ({ value: m.id, label: m.id, hint: m.provider })),
              ]}
              className="lg:w-56"
            />
            {/* Keyed by the applied value, so removing the chip also clears the box. */}
            <RouteFilter
              key={filters.route ?? ''}
              value={filters.route}
              onChange={(v) => setFilter('route', v)}
            />
            <Select
              aria-label="Latency"
              value={filters.min_latency_ms ?? 'any'}
              onValueChange={(v) => setFilter('min_latency_ms', v === 'any' ? undefined : v)}
              options={LATENCY_OPTIONS}
              className="lg:w-40"
            />
          </div>
        </div>
        {active.length > 0 && (
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-border pt-3">
            {active.map((k) => (
              <button
                key={k}
                type="button"
                onClick={() => setFilter(k, undefined)}
                className="inline-flex h-6 items-center gap-1 rounded-md bg-surface-2 px-2 text-xs text-foreground ring-1 ring-border ring-inset hover:bg-surface-hover"
                aria-label={`Remove filter ${labelOf(k)}`}
              >
                <span className="text-muted">{labelOf(k)}:</span>
                <span className="max-w-48 truncate font-medium">{valueOf(k, filters[k]!)}</span>
                <X className="size-3 text-subtle" />
              </button>
            ))}
            <Button size="xs" variant="ghost" onClick={clearAll}>
              Clear all
            </Button>
          </div>
        )}
      </Card>

      <Card className="overflow-hidden">
        {traces.isPending ? (
          <SkeletonRows rows={10} />
        ) : traces.error ? (
          <ErrorState error={traces.error} onRetry={() => void traces.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            title="No requests match"
            description={
              active.length
                ? 'Try removing a filter or choosing a longer window.'
                : 'Nothing went through the gateway in this window.'
            }
            action={
              active.length > 0 && (
                <Button size="sm" onClick={clearAll}>
                  Clear filters
                </Button>
              )
            }
          />
        ) : (
          <>
            {/* Phones: one card per request. */}
            <ul className="divide-y divide-border md:hidden">
              {rows.map((r) => (
                <li key={r.request_id}>
                  <Link to={detail(r)} className="block px-4 py-3 active:bg-surface-hover">
                    <div className="flex items-center justify-between gap-2">
                      <TraceStatusBadge plain status={r.status} code={r.error_code} />
                      <span className="tabular text-xs text-muted">{formatTime(r.created_at)}</span>
                    </div>
                    <p className="mt-1.5 truncate text-[13px] font-medium">
                      {r.model ?? r.requested_model ?? 'No model'}
                      {r.fallback_used && (
                        <span className="ml-1.5 text-xs text-warning-foreground">· fallback</span>
                      )}
                    </p>
                    <p className="tabular mt-0.5 text-xs text-muted">
                      {r.route ?? 'no route'} · {formatMs(r.latency_ms)} · {formatInr(r.cost_inr)}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
            {/* Wider screens: the table. */}
            <div className="hidden md:block">
              <Table>
                <THead>
                  <tr>
                    <TH>Time</TH>
                    <TH>Status</TH>
                    <TH>Route</TH>
                    <TH>Model</TH>
                    <TH align="right">Tokens</TH>
                    <TH align="right">Cost</TH>
                    <TH align="right">Latency</TH>
                    <TH>Request</TH>
                  </tr>
                </THead>
                <tbody>
                  {rows.map((r) => (
                    <TR key={r.request_id} interactive onClick={() => navigate(detail(r))}>
                      <TD className="tabular text-muted">
                        <RelativeTime iso={r.created_at} />
                      </TD>
                      <TD>
                        <TraceStatusBadge status={r.status} code={r.error_code} />
                      </TD>
                      <TD className="max-w-40 truncate">
                        {r.route ?? <span className="text-subtle">—</span>}
                      </TD>
                      <TD className="max-w-64">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate">{r.model ?? r.requested_model ?? '—'}</span>
                          {r.fallback_used && (
                            <Tooltip content={`Fallback: ${r.attempt_count} attempts`}>
                              <span tabIndex={0} className="inline-flex">
                                <Badge tone="warning" icon={<ArrowRightLeft />}>
                                  Fallback
                                </Badge>
                              </span>
                            </Tooltip>
                          )}
                          {r.stream && <Badge>Stream</Badge>}
                        </span>
                      </TD>
                      <TD align="right">
                        {r.prompt_tokens === null && r.completion_tokens === null
                          ? '—'
                          : formatCount((r.prompt_tokens ?? 0) + (r.completion_tokens ?? 0))}
                      </TD>
                      <TD align="right">{formatInr(r.cost_inr)}</TD>
                      <TD align="right">
                        <span
                          className={r.latency_ms >= 10_000 ? 'text-warning-foreground' : undefined}
                        >
                          {formatMs(r.latency_ms)}
                        </span>
                      </TD>
                      <TD>
                        <Link
                          to={detail(r)}
                          onClick={(e) => e.stopPropagation()}
                          className="font-mono text-xs text-muted hover:text-foreground hover:underline"
                        >
                          {shortId(r.request_id, 10, 4)}
                        </Link>
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
              <span>
                {formatCount(rows.length)} {rows.length === 1 ? 'request' : 'requests'} shown
              </span>
              {traces.hasNextPage && (
                <Button
                  size="sm"
                  onClick={() => void traces.fetchNextPage()}
                  loading={traces.isFetchingNextPage}
                >
                  Load more
                </Button>
              )}
            </div>
          </>
        )}
      </Card>
    </>
  );
}

/** Applies on Enter or blur, not on each keystroke (each value is a query). */
function RouteFilter({
  value,
  onChange,
}: {
  value?: string;
  onChange: (v: string | undefined) => void;
}) {
  const [draft, setDraft] = useState(value ?? '');
  const apply = () => {
    const v = draft.trim();
    if (v !== (value ?? '')) onChange(v || undefined);
  };
  return (
    <Input
      aria-label="Route"
      placeholder="Route"
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={apply}
      onKeyDown={(e) => e.key === 'Enter' && apply()}
      className="lg:w-40"
    />
  );
}

function labelOf(k: FilterKey): string {
  return {
    status: 'Status',
    model: 'Model',
    route: 'Route',
    session_id: 'Session',
    trace_id: 'Trace',
    min_latency_ms: 'Latency',
  }[k];
}

function valueOf(k: FilterKey, v: string): string {
  if (k === 'status') return TRACE_STATUS_META[v as TraceStatus]?.label ?? v;
  if (k === 'min_latency_ms') return `> ${formatMs(Number(v))}`;
  if (k === 'trace_id') return shortId(v, 8, 4);
  return v;
}
