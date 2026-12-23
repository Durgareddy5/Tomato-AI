import { useQuery } from '@tanstack/react-query';
import { Bot, ChevronRight } from 'lucide-react';
import { Link, useParams } from 'react-router';
import { api, ApiError } from '@/api/client';
import { useTeams } from '@/api/queries';
import type { SessionDetail, SessionRequest, Span } from '@/api/types';
import { useScope } from '@/app/scope';
import { TraceStatusBadge } from '@/components/domain/status';
import { Waterfall, waterfallRows } from '@/components/domain/waterfall';
import { PageHeader } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardBody } from '@/components/ui/card';
import { IdText } from '@/components/ui/copy-button';
import { EmptyState, ErrorState } from '@/components/ui/feedback';
import { PageSpinner } from '@/components/ui/spinner';
import {
  formatCount,
  formatDateTime,
  formatInr,
  formatMs,
  formatTime,
  pluralize,
  shortId,
} from '@/utils/format';

interface Turn {
  traceId: string;
  start: number;
  agent: Span | undefined;
  requests: SessionRequest[];
  spans: Span[];
}

/** One trace per customer message (§10.2): a trace is a turn. */
function turnsOf(detail: SessionDetail): Turn[] {
  const byTrace = new Map<string, Turn>();
  const turn = (traceId: string, start: number) => {
    let t = byTrace.get(traceId);
    if (!t) {
      t = { traceId, start, agent: undefined, requests: [], spans: [] };
      byTrace.set(traceId, t);
    }
    t.start = Math.min(t.start, start);
    return t;
  };
  for (const r of detail.requests) turn(r.trace_id, Date.parse(r.created_at)).requests.push(r);
  for (const s of detail.spans) {
    if (!s.trace_id) continue;
    const t = turn(s.trace_id, Date.parse(s.created_at));
    t.spans.push(s);
    if (s.kind === 'agent' && !t.agent) t.agent = s;
  }
  return [...byTrace.values()].sort((a, b) => a.start - b.start);
}

export function ConversationPage() {
  const { teamId = '', sessionId = '' } = useParams();
  const scope = useScope();
  const teams = useTeams();
  const session = useQuery({
    queryKey: ['session', teamId, sessionId],
    queryFn: () =>
      api.get<SessionDetail>(`/sessions/${encodeURIComponent(sessionId)}`, { team_id: teamId }),
  });
  const crumbs = [
    { label: 'Conversations', to: '/conversations' },
    { label: shortId(sessionId, 14, 4) },
  ];

  if (session.isPending) {
    return (
      <>
        <PageHeader title="Conversation" breadcrumbs={crumbs} />
        <PageSpinner />
      </>
    );
  }
  if (session.error) {
    const missing = session.error instanceof ApiError && session.error.status === 404;
    return (
      <>
        <PageHeader title="Conversation" breadcrumbs={crumbs} />
        <Card>
          {missing ? (
            <EmptyState
              title="No such conversation"
              description="Traces are kept 30 days, and you see only your teams’ conversations."
              action={
                <Button size="sm" asChild>
                  <Link to={`/conversations${scope.search}`}>All conversations</Link>
                </Button>
              }
            />
          ) : (
            <ErrorState error={session.error} onRetry={() => void session.refetch()} />
          )}
        </Card>
      </>
    );
  }

  const d = session.data;
  const turns = turnsOf(d);
  const cost = d.requests.reduce((sum, r) => sum + Number(r.cost_inr ?? 0), 0);
  const tokens = d.requests.reduce(
    (sum, r) => sum + (r.prompt_tokens ?? 0) + (r.completion_tokens ?? 0),
    0,
  );
  const failed = d.requests.filter((r) => r.status !== 'success').length;
  const tools = d.spans.filter((s) => s.kind === 'tool').length;
  const teamName = teams.data?.find((t) => t.id === d.team_id)?.name;
  const link = (id: string) => `/traces/${encodeURIComponent(id)}${scope.search}`;

  return (
    <>
      <PageHeader
        documentTitle={`Conversation ${shortId(sessionId, 10, 4)}`}
        breadcrumbs={crumbs}
        title="Conversation"
        description={
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <IdText value={d.session_id} />
            <span>· {teamName ?? shortId(d.team_id, 8, 4)}</span>
            <span>· started {formatDateTime(d.requests[0]?.created_at)}</span>
          </span>
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
        {[
          { label: 'Turns', value: formatCount(turns.length) },
          { label: 'Model calls', value: formatCount(d.requests.length) },
          { label: 'Tool calls', value: formatCount(tools) },
          { label: 'Failed calls', value: formatCount(failed), warn: failed > 0 },
          { label: 'Tokens', value: formatCount(tokens) },
          { label: 'Cost', value: formatInr(cost) },
        ].map((m) => (
          <Card key={m.label} className="px-4 py-3">
            <p className="text-xs text-muted">{m.label}</p>
            <p
              className={`tabular mt-0.5 text-lg font-semibold ${m.warn ? 'text-danger-foreground' : ''}`}
            >
              {m.value}
            </p>
          </Card>
        ))}
      </div>

      <ol className="flex flex-col gap-4">
        {turns.map((t, i) => (
          <li key={t.traceId}>
            <TurnCard turn={t} index={i} link={link} />
          </li>
        ))}
      </ol>
      {d.requests.length >= 500 && (
        <p className="mt-4 text-center text-xs text-muted">
          Showing the first 500 model calls of this conversation.
        </p>
      )}
    </>
  );
}

function TurnCard({
  turn,
  index,
  link,
}: {
  turn: Turn;
  index: number;
  link: (requestId: string) => string;
}) {
  const a = turn.agent?.attrs ?? {};
  const rows = waterfallRows(turn.requests, turn.spans, link);
  const last = turn.requests.at(-1);
  const total = turn.agent?.duration_ms;
  return (
    <Card className="overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-2/40 px-4 py-3 sm:px-5">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-7 shrink-0 items-center justify-center rounded-full bg-surface text-xs font-semibold ring-1 ring-border">
            {index + 1}
          </span>
          <div className="min-w-0">
            <p className="text-[13px] font-medium">
              Turn {a['turn'] !== undefined ? String(a['turn']) : index + 1}
              <span className="ml-2 font-normal text-muted">
                {formatTime(new Date(turn.start).toISOString())}
              </span>
            </p>
            <p className="text-xs text-muted">
              {pluralize(turn.requests.length, 'model call')}
              {a['tool.calls'] !== undefined &&
                ` · ${pluralize(Number(a['tool.calls']), 'tool call')}`}
              {total !== undefined && ` · ${formatMs(total)}`}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {a['final.status'] !== undefined && (
            <Badge tone="info" icon={<Bot />}>
              {String(a['final.status']).replace(/_/g, ' ')}
            </Badge>
          )}
          {a['final.overridden'] === true && (
            <Badge
              tone="warning"
              title="The model’s claimed outcome did not match what the tools did (or it gave no usable answer), so the status comes from the tool results"
            >
              claim overridden
            </Badge>
          )}
          {a['stop.reason'] !== undefined && a['stop.reason'] !== 'answered' && (
            <Badge tone="warning">{String(a['stop.reason']).replace(/_/g, ' ')}</Badge>
          )}
        </div>
      </div>
      <CardBody className="flex flex-col gap-4">
        {last?.response_preview && (
          <div className="flex gap-2.5">
            <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-full bg-primary-soft text-primary-soft-foreground">
              <Bot className="size-3.5" />
            </span>
            <p className="min-w-0 rounded-lg rounded-tl-sm bg-surface-2 px-3 py-2 text-[13px] leading-relaxed whitespace-pre-wrap">
              {last.response_preview}
            </p>
          </div>
        )}
        {rows.length > 0 && <Waterfall rows={rows} />}
        {turn.requests.length > 0 && (
          <details className="group rounded-lg border border-border">
            <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2 text-[13px] font-medium select-none">
              <ChevronRight className="size-4 text-subtle transition-transform group-open:rotate-90" />
              Model calls in this turn
            </summary>
            <ul className="divide-y divide-border border-t border-border">
              {turn.requests.map((r) => (
                <li key={r.request_id} className="px-3 py-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-2">
                      <TraceStatusBadge status={r.status} code={r.error_code} />
                      <span className="truncate text-[13px]">{r.model ?? r.requested_model}</span>
                      {r.fallback_used && <Badge tone="warning">fallback</Badge>}
                      {r.cache_decision === 'hit' && <Badge tone="success">cache hit</Badge>}
                      {r.repair_used && <Badge>repaired</Badge>}
                      {r.blocked_topic && <Badge tone="info">blocked: {r.blocked_topic}</Badge>}
                    </span>
                    <span className="tabular flex items-center gap-3 text-xs text-muted">
                      {formatMs(r.latency_ms)} · {formatInr(r.cost_inr)}
                      <Link
                        to={link(r.request_id)}
                        className="font-medium text-foreground hover:underline"
                      >
                        Open
                      </Link>
                    </span>
                  </div>
                  {(r.prompt_preview || r.response_preview) && (
                    <div className="mt-2 grid gap-2 md:grid-cols-2">
                      <Preview label="Prompt" text={r.prompt_preview} />
                      <Preview label="Response" text={r.response_preview} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          </details>
        )}
      </CardBody>
    </Card>
  );
}

function Preview({ label, text }: { label: string; text: string | null }) {
  return (
    <div className="min-w-0">
      <p className="mb-1 text-[11px] text-subtle">{label}</p>
      <pre className="scrollbar-thin max-h-40 overflow-auto rounded-md bg-surface-2 p-2 font-mono text-[11.5px] leading-relaxed break-words whitespace-pre-wrap">
        {text ?? '—'}
      </pre>
    </div>
  );
}
