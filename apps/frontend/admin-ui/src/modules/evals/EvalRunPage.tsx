import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  FlaskConical,
  Rocket,
  Search,
  Trophy,
  X,
} from 'lucide-react';
import { Fragment, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router';
import type { EvalCell, EvalResult, EvalRun } from '@/api/types';
import { useScope } from '@/app/scope';
import { RunStatusBadge } from '@/components/domain/status';
import { TeamRequired } from '@/components/domain/team-required';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody, CardHeader, DescriptionList } from '@/components/ui/card';
import { IdText } from '@/components/ui/copy-button';
import { Callout, EmptyState, ErrorState, Skeleton, SkeletonRows } from '@/components/ui/feedback';
import { Input } from '@/components/ui/input';
import { Segmented } from '@/components/ui/segmented';
import { Select } from '@/components/ui/select';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { Tooltip } from '@/components/ui/tooltip';
import { useAccess } from '@/modules/auth/useMe';
import { usePrompt } from '@/modules/prompts/api';
import { PromoteDialog } from '@/modules/prompts/PromoteDialog';
import { cn } from '@/utils/cn';
import {
  formatDateTime,
  formatInr,
  formatMs,
  formatPercent,
  pluralize,
  shortId,
} from '@/utils/format';
import { useResults, useRun } from './api';
import { Progress } from './EvalsPage';

const configOf = (c: { version: number; model: string }) => `v${c.version} · ${c.model}`;
const configKey = (c: { version: number; model: string }) => `${c.version}\u0000${c.model}`;

/** One eval run: the comparison of every version × model, then each case's result. */
export function EvalRunPage() {
  const { runId = '' } = useParams();
  const scope = useScope();
  const run = useRun(scope.teamId, runId);

  const breadcrumbs = [{ label: 'Evaluations', to: '/evals' }, { label: `Run ${shortId(runId)}` }];

  if (scope.teamId === null) {
    return (
      <>
        <PageHeader title="Eval run" breadcrumbs={breadcrumbs} />
        <TeamRequired what="Eval runs" />
      </>
    );
  }
  if (run.isPending) {
    return (
      <>
        <PageHeader title="Eval run" breadcrumbs={breadcrumbs} />
        <div className="space-y-4">
          <Skeleton className="h-24 w-full rounded-xl" />
          <Card>
            <SkeletonRows rows={4} />
          </Card>
        </div>
      </>
    );
  }
  if (run.error) {
    return (
      <>
        <PageHeader title="Eval run" breadcrumbs={breadcrumbs} />
        <Card>
          <ErrorState error={run.error} onRetry={() => void run.refetch()} />
        </Card>
      </>
    );
  }
  return (
    <RunView
      teamId={scope.teamId}
      search={scope.search}
      run={run.data.run}
      cells={run.data.comparison}
      breadcrumbs={breadcrumbs}
    />
  );
}

function RunView({
  teamId,
  search,
  run,
  cells,
  breadcrumbs,
}: {
  teamId: string;
  search: string;
  run: EvalRun;
  cells: EvalCell[];
  breadcrumbs: Array<{ label: string; to?: string }>;
}) {
  const access = useAccess();
  const canManage = access.can(teamId, 'manage');
  const [promoting, setPromoting] = useState(false);
  const best = cells.find((c) => c.is_best);
  // Promotion needs the prompt's versions and labels; loaded only when it can be offered.
  const canPromote = canManage && run.status === 'succeeded' && best !== undefined;
  const prompt = usePrompt(canPromote ? teamId : null, run.prompt);
  const active = run.status === 'queued' || run.status === 'running';
  const cases =
    run.versions.length * run.models.length > 0
      ? run.progress.total / (run.versions.length * run.models.length)
      : 0;

  return (
    <>
      <PageHeader
        breadcrumbs={breadcrumbs}
        documentTitle={`Eval run ${shortId(run.id)}`}
        title={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="font-mono">{run.prompt}</span>
            <RunStatusBadge status={run.status} />
          </span>
        }
        description={
          <>
            {run.versions.map((v) => `v${v}`).join(', ')} on {run.dataset} v{run.dataset_version} ·{' '}
            {pluralize(run.models.length, 'model')} · {pluralize(cases, 'case')}
          </>
        }
        actions={
          <>
            <Button asChild>
              <Link to={`/prompts/${encodeURIComponent(run.prompt)}${search}`}>
                Open prompt <ArrowUpRight />
              </Link>
            </Button>
            {canPromote && (
              <Button
                variant="primary"
                disabled={!prompt.data}
                loading={prompt.isPending}
                onClick={() => setPromoting(true)}
              >
                <Rocket /> Promote v{best.version}
              </Button>
            )}
          </>
        }
      />

      <div className="space-y-6">
        <RunSummary run={run} />

        {run.status === 'failed' && run.error && (
          <Callout tone="danger" icon={<AlertTriangle />} title="The run stopped">
            {run.error}
          </Callout>
        )}
        {active && (
          <Callout
            tone="info"
            title={run.status === 'queued' ? 'Waiting for the eval runner' : 'Running'}
          >
            Results fill in as cases finish; this page updates by itself.
          </Callout>
        )}

        <Comparison cells={cells} active={active} />
        <Results teamId={teamId} run={run} search={search} isAdmin={access.isPlatformAdmin} />
      </div>

      {promoting && prompt.data && best && (
        <PromoteDialog
          teamId={teamId}
          d={prompt.data}
          initialVersion={best.version}
          initialRunId={run.id}
          onClose={() => setPromoting(false)}
        />
      )}
    </>
  );
}

function RunSummary({ run }: { run: EvalRun }) {
  const duration =
    run.started_at && run.finished_at
      ? formatMs(new Date(run.finished_at).getTime() - new Date(run.started_at).getTime())
      : null;
  return (
    <Card>
      <CardBody>
        <DescriptionList
          columns={3}
          items={[
            { label: 'Progress', value: <Progress run={run} /> },
            {
              label: 'Created',
              value: (
                <span title={formatDateTime(run.created_at)}>
                  <RelativeTime iso={run.created_at} />
                </span>
              ),
            },
            {
              label: 'Duration',
              value: duration ?? (run.started_at ? 'In progress' : 'Not started'),
            },
            { label: 'Dataset', value: `${run.dataset} v${run.dataset_version}` },
            { label: 'Models', value: run.models.join(', ') },
            { label: 'Run id', value: <IdText value={run.id} display={shortId(run.id)} /> },
          ]}
        />
      </CardBody>
    </Card>
  );
}

// ------------------------------------------------------------------ comparison

/** Same order as the server's pick of the best: accuracy, then fewer errors, then lower ₹. */
function rank(a: EvalCell, b: EvalCell): number {
  if (a.accuracy === null || b.accuracy === null)
    return a.accuracy === null ? (b.accuracy === null ? 0 : 1) : -1;
  if (a.accuracy !== b.accuracy) return b.accuracy - a.accuracy;
  if ((a.error_rate ?? 0) !== (b.error_rate ?? 0)) return (a.error_rate ?? 0) - (b.error_rate ?? 0);
  return Number(a.cost_inr) - Number(b.cost_inr);
}

function Comparison({ cells, active }: { cells: EvalCell[]; active: boolean }) {
  const ranked = useMemo(() => [...cells].sort(rank), [cells]);
  const best = ranked.find((c) => c.is_best);
  const tied = ranked.filter((c) => c.within_noise && !c.is_best).length;

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Comparison"
        description="Accuracy with its 95% Wilson interval. A failed case counts as wrong; the error column shows how many failed."
      />
      {cells.length === 0 ? (
        <EmptyState
          icon={<FlaskConical />}
          title="No results yet"
          description="The comparison appears once cases finish."
        />
      ) : (
        <>
          <Table>
            <THead>
              <tr>
                <TH>Configuration</TH>
                <TH>Accuracy</TH>
                <TH align="right">Cases</TH>
                <TH align="right">Errors</TH>
                <TH align="right">Valid JSON</TH>
                <TH align="right">Latency avg</TH>
                <TH align="right">p95</TH>
                <TH align="right">Cost</TH>
                <TH align="right">Per case</TH>
              </tr>
            </THead>
            <tbody>
              {ranked.map((c) => (
                <TR key={configKey(c)} className={cn(c.is_best && 'bg-success-soft/40')}>
                  <TD>
                    <span className="flex items-center gap-2">
                      <span className="font-mono text-xs">{configOf(c)}</span>
                      {c.is_best && (
                        <Badge tone="success" icon={<Trophy />}>
                          Best
                        </Badge>
                      )}
                      {!c.is_best && c.within_noise && (
                        <Tooltip content="Its 95% interval overlaps the best one's: this data cannot tell the two apart.">
                          <span
                            tabIndex={0}
                            className="rounded-md outline-none focus-visible:ring-2 focus-visible:ring-ring"
                          >
                            <Badge tone="neutral">Within noise</Badge>
                          </span>
                        </Tooltip>
                      )}
                    </span>
                  </TD>
                  <TD>
                    <AccuracyCell cell={c} />
                  </TD>
                  <TD align="right" className="text-muted">
                    {c.n}/{c.planned}
                  </TD>
                  <TD
                    align="right"
                    className={cn(c.errors > 0 ? 'text-danger-foreground' : 'text-muted')}
                  >
                    {c.errors}
                  </TD>
                  <TD align="right">{formatPercent(c.valid_json_rate)}</TD>
                  <TD align="right">{formatMs(c.latency_ms.avg)}</TD>
                  <TD align="right" className="text-muted">
                    {formatMs(c.latency_ms.p95)}
                  </TD>
                  <TD align="right">
                    <CostValue value={c.cost_inr} complete={c.cost_complete} />
                  </TD>
                  <TD align="right" className="text-muted">
                    {c.cost_per_case_inr === null ? '—' : formatInr(c.cost_per_case_inr)}
                  </TD>
                </TR>
              ))}
            </tbody>
          </Table>
          {best && (
            <p className="border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
              {active ? 'So far, ' : ''}
              <span className="font-medium text-foreground">{configOf(best)}</span> leads.{' '}
              {tied === 0
                ? 'No other configuration overlaps its interval.'
                : `${pluralize(tied, 'other configuration')} ${tied === 1 ? 'overlaps' : 'overlap'} its interval: a difference this size may be noise, and more cases would separate them.`}
            </p>
          )}
        </>
      )}
    </Card>
  );
}

/** The accuracy as a number, plus its interval drawn on a 0–100% track. */
function AccuracyCell({ cell }: { cell: EvalCell }) {
  if (cell.accuracy === null) return <span className="text-muted">—</span>;
  const ci = cell.ci95;
  const label = ci
    ? `${formatPercent(cell.accuracy)}, 95% interval ${formatPercent(ci.low, 0)} to ${formatPercent(ci.high, 0)}`
    : formatPercent(cell.accuracy);
  return (
    <span className="flex items-center gap-3" aria-label={label} role="img">
      <span className="tabular w-12 text-right font-medium">{formatPercent(cell.accuracy)}</span>
      <span className="relative h-2 w-28 shrink-0 rounded-full bg-surface-2" aria-hidden>
        {ci && (
          <span
            className="absolute inset-y-0 rounded-full bg-[var(--chart-1)] opacity-35"
            style={{ left: `${ci.low * 100}%`, width: `${Math.max(ci.high - ci.low, 0) * 100}%` }}
          />
        )}
        <span
          className="absolute top-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-[var(--chart-1)] ring-2 ring-surface"
          style={{ left: `${cell.accuracy * 100}%` }}
        />
      </span>
      {ci && (
        <span className="tabular text-xs text-muted" aria-hidden>
          {formatPercent(ci.low, 0)}–{formatPercent(ci.high, 0)}
        </span>
      )}
    </span>
  );
}

function CostValue({ value, complete }: { value: string; complete: boolean }) {
  if (complete) return <>{formatInr(value)}</>;
  return (
    <Tooltip content="Still settling: some calls are not in the usage ledger yet.">
      <span
        tabIndex={0}
        className="rounded-sm text-muted outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        ≥ {formatInr(value)}
      </span>
    </Tooltip>
  );
}

// ------------------------------------------------------------------ results

type Outcome = 'all' | 'wrong' | 'error' | 'correct';
const PAGE = 100;

const outcomeOf = (r: EvalResult): Exclude<Outcome, 'all'> =>
  r.correct === null ? 'error' : r.correct ? 'correct' : 'wrong';

function Results({
  teamId,
  run,
  search,
  isAdmin,
}: {
  teamId: string;
  run: EvalRun;
  search: string;
  isAdmin: boolean;
}) {
  const results = useResults(teamId, run.id, run.progress.done);
  const [outcome, setOutcome] = useState<Outcome>('all');
  const [config, setConfig] = useState('all');
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(PAGE);
  const [open, setOpen] = useState<string | null>(null);

  const all = useMemo(() => results.data ?? [], [results.data]);
  const configs = useMemo(() => {
    const seen = new Map<string, string>();
    for (const r of all) seen.set(configKey(r), configOf(r));
    return [...seen].map(([value, label]) => ({ value, label }));
  }, [all]);
  const counts = useMemo(() => {
    const c = { all: 0, wrong: 0, error: 0, correct: 0 };
    for (const r of all) {
      if (config !== 'all' && configKey(r) !== config) continue;
      c.all++;
      c[outcomeOf(r)]++;
    }
    return c;
  }, [all, config]);
  const q = query.trim().toLowerCase();
  const shown = all.filter(
    (r) =>
      (outcome === 'all' || outcomeOf(r) === outcome) &&
      (config === 'all' || configKey(r) === config) &&
      (!q || r.case.toLowerCase().includes(q)),
  );
  const multi = configs.length > 1;

  return (
    <Card className="overflow-hidden">
      <CardHeader
        title="Results"
        description="Every case of every configuration. Open a row for the answer the scorer saw."
      />
      <div className="flex flex-col gap-2 border-b border-border px-4 py-3 sm:flex-row sm:flex-wrap sm:items-center sm:px-5">
        <Segmented
          aria-label="Outcome"
          size="sm"
          value={outcome}
          onValueChange={(v) => {
            setOutcome(v);
            setLimit(PAGE);
          }}
          options={[
            { value: 'all', label: `All ${counts.all}` },
            { value: 'wrong', label: `Wrong ${counts.wrong}` },
            { value: 'error', label: `Failed ${counts.error}` },
            { value: 'correct', label: `Correct ${counts.correct}` },
          ]}
        />
        {multi && (
          <Select
            aria-label="Configuration"
            size="sm"
            className="sm:w-64"
            value={config}
            onValueChange={(v) => {
              setConfig(v);
              setLimit(PAGE);
            }}
            options={[{ value: 'all', label: 'All configurations' }, ...configs]}
          />
        )}
        <div className="relative sm:ml-auto sm:w-56">
          <Search
            className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle"
            aria-hidden
          />
          <Input
            aria-label="Search cases"
            placeholder="Search cases"
            className="h-8 pl-8"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(PAGE);
            }}
          />
        </div>
      </div>

      {results.isPending && run.progress.done > 0 ? (
        <SkeletonRows rows={6} />
      ) : results.error ? (
        <ErrorState error={results.error} onRetry={() => void results.refetch()} />
      ) : all.length === 0 ? (
        <EmptyState
          icon={<FlaskConical />}
          title="No results yet"
          description="Cases appear here as they finish."
        />
      ) : shown.length === 0 ? (
        <EmptyState
          title="No case matches"
          description="Change the outcome, configuration or search."
        />
      ) : (
        <>
          <Table>
            <THead>
              <tr>
                <TH className="w-8">
                  <span className="sr-only">Details</span>
                </TH>
                <TH>Case</TH>
                {multi && <TH>Configuration</TH>}
                <TH>Outcome</TH>
                <TH>Detail</TH>
                <TH align="right">Latency</TH>
                <TH align="right">Cost</TH>
                <TH>Request</TH>
              </tr>
            </THead>
            <tbody>
              {shown.slice(0, limit).map((r) => {
                const key = `${configKey(r)}\u0000${r.position}`;
                const expanded = open === key;
                const note = r.error ?? r.detail;
                return (
                  <Fragment key={key}>
                    <TR interactive onClick={() => setOpen(expanded ? null : key)}>
                      <TD>
                        <button
                          type="button"
                          className="grid size-6 place-items-center rounded-md text-muted outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
                          aria-expanded={expanded}
                          aria-label={`${expanded ? 'Hide' : 'Show'} the answer for ${r.case}`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setOpen(expanded ? null : key);
                          }}
                        >
                          {expanded ? (
                            <ChevronDown className="size-4" />
                          ) : (
                            <ChevronRight className="size-4" />
                          )}
                        </button>
                      </TD>
                      <TD>
                        <span className="tabular mr-2 text-xs text-subtle">#{r.position}</span>
                        <span className="font-medium">{r.case}</span>
                      </TD>
                      {multi && <TD className="font-mono text-xs text-muted">{configOf(r)}</TD>}
                      <TD>
                        <OutcomeBadge result={r} />
                      </TD>
                      <TD
                        className="max-w-80 truncate text-xs text-muted"
                        title={note ?? undefined}
                      >
                        {note ?? '—'}
                      </TD>
                      <TD align="right">{formatMs(r.latency_ms)}</TD>
                      <TD align="right" className="text-muted">
                        {r.cost_inr === null ? '—' : formatInr(r.cost_inr)}
                      </TD>
                      <TD onClick={(e) => e.stopPropagation()}>
                        <RequestCell id={r.request_id} search={search} isAdmin={isAdmin} />
                      </TD>
                    </TR>
                    {expanded && (
                      <tr className="border-b border-border bg-surface-2/50">
                        <td colSpan={multi ? 8 : 7} className="px-4 py-4 sm:px-5">
                          <ResultDetail result={r} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </Table>
          <div className="flex items-center justify-between gap-3 border-t border-border px-4 py-2.5 text-xs text-muted sm:px-5">
            <span>
              Showing {Math.min(limit, shown.length)} of {shown.length}
            </span>
            {shown.length > limit && (
              <Button size="sm" variant="ghost" onClick={() => setLimit((l) => l + PAGE)}>
                Show more
              </Button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

function OutcomeBadge({ result }: { result: EvalResult }) {
  switch (outcomeOf(result)) {
    case 'correct':
      return (
        <Badge tone="success" icon={<Check />}>
          Correct
        </Badge>
      );
    case 'wrong':
      return (
        <Badge tone="danger" icon={<X />}>
          Wrong
        </Badge>
      );
    case 'error':
      return (
        <Badge tone="warning" icon={<AlertTriangle />}>
          Failed{result.http_status ? ` · ${result.http_status}` : ''}
        </Badge>
      );
  }
}

/**
 * Eval calls go through the gateway on the platform's eval team, so their
 * traces belong to that team: only a platform admin can open them.
 */
function RequestCell({
  id,
  search,
  isAdmin,
}: {
  id: string | null;
  search: string;
  isAdmin: boolean;
}) {
  if (!id) return <span className="text-muted">—</span>;
  if (!isAdmin) return <IdText value={id} display={shortId(id)} />;
  return (
    <Link
      to={`/traces/${encodeURIComponent(id)}${search}`}
      className="inline-flex items-center gap-1 font-mono text-[12px] text-primary hover:underline"
      title="Open the trace"
    >
      {shortId(id)}
      <ArrowUpRight className="size-3" aria-hidden />
    </Link>
  );
}

function ResultDetail({ result }: { result: EvalResult }) {
  const out = result.output;
  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
      <div className="min-w-0 space-y-2">
        <h3 className="text-xs font-medium text-muted">Answer</h3>
        {out === null ? (
          <p className="text-[13px] text-muted">
            No answer: the case failed before the model replied.
          </p>
        ) : (
          <>
            {out.content !== null && out.content !== '' && (
              <pre className="scrollbar-thin max-h-72 overflow-auto rounded-lg border border-border bg-surface p-3 font-mono text-[12px] leading-relaxed break-words whitespace-pre-wrap">
                {out.content}
              </pre>
            )}
            {out.tool_calls.map((t, i) => (
              <div key={i} className="rounded-lg border border-border bg-surface p-3">
                <p className="mb-1 font-mono text-[12px] font-medium">{t.name}()</p>
                <pre className="scrollbar-thin max-h-48 overflow-auto font-mono text-[12px] break-words whitespace-pre-wrap text-muted">
                  {prettyJson(t.arguments)}
                </pre>
              </div>
            ))}
            {(out.content === null || out.content === '') && out.tool_calls.length === 0 && (
              <p className="text-[13px] text-muted">The model returned an empty answer.</p>
            )}
          </>
        )}
      </div>
      <div className="min-w-0 space-y-2">
        <h3 className="text-xs font-medium text-muted">Scoring</h3>
        <DescriptionList
          columns={1}
          items={[
            { label: 'Scorer', value: result.detail ?? '—', hidden: result.detail === null },
            { label: 'Error', value: result.error, hidden: result.error === null },
            {
              label: 'HTTP status',
              value: result.http_status,
              hidden: result.http_status === null,
            },
            {
              label: 'Valid JSON',
              value: result.valid_json ? 'Yes' : 'No',
              hidden: result.valid_json === null,
            },
          ]}
        />
      </div>
    </div>
  );
}

/** Tool arguments arrive as the model's JSON string; indent it when it parses. */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
