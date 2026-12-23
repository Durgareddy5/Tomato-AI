import { useInfiniteQuery } from '@tanstack/react-query';
import { MessagesSquare } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { api } from '@/api/client';
import { useTeams } from '@/api/queries';
import type { SessionsResponse, SessionSummary } from '@/api/types';
import { useScope } from '@/app/scope';
import { RelativeTime } from '@/components/domain/time';
import { PageHeader, WindowPicker } from '@/components/layout/page-header';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { Table, TD, TH, THead, TR } from '@/components/ui/table';
import { formatCount, formatInr, formatMs, pluralize, shortId } from '@/utils/format';

export function ConversationsPage() {
  const scope = useScope();
  const navigate = useNavigate();
  const teams = useTeams();
  const teamName = (id: string | null) =>
    id ? (teams.data?.find((t) => t.id === id)?.name ?? shortId(id, 8, 4)) : '—';

  const query = { window: scope.window, team_id: scope.teamId ?? undefined, limit: 25 };
  const sessions = useInfiniteQuery({
    queryKey: ['sessions', query],
    queryFn: ({ pageParam }) =>
      api.get<SessionsResponse>('/sessions', { ...query, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = sessions.data?.pages.flatMap((p) => p.data) ?? [];
  const link = (s: SessionSummary) =>
    `/conversations/${s.team_id}/${encodeURIComponent(s.session_id)}${scope.search}`;
  const duration = (s: SessionSummary) => Date.parse(s.last_at) - Date.parse(s.started_at);

  return (
    <>
      <PageHeader
        title="Conversations"
        description="Agent sessions (X-Tomato-Session-Id), each with its turns, model calls and tool calls."
        actions={<WindowPicker />}
      />
      <Card className="overflow-hidden">
        {sessions.isPending ? (
          <SkeletonRows rows={8} />
        ) : sessions.error ? (
          <ErrorState error={sessions.error} onRetry={() => void sessions.refetch()} />
        ) : rows.length === 0 ? (
          <EmptyState
            icon={<MessagesSquare />}
            title="No conversations in this window"
            description="A conversation appears when an agent sends X-Tomato-Session-Id with its gateway calls, like the refund agent does."
          />
        ) : (
          <>
            <ul className="divide-y divide-border md:hidden">
              {rows.map((s) => (
                <li key={`${s.team_id}:${s.session_id}`}>
                  <Link to={link(s)} className="block px-4 py-3 active:bg-surface-hover">
                    <div className="flex items-center justify-between gap-2">
                      <code className="truncate font-mono text-xs">
                        {shortId(s.session_id, 14, 4)}
                      </code>
                      <RelativeTime iso={s.last_at} className="shrink-0 text-xs text-muted" />
                    </div>
                    <p className="mt-1 text-[13px]">
                      {pluralize(s.turns, 'turn')} · {pluralize(s.requests, 'call')}
                      {s.errors > 0 && (
                        <span className="text-danger-foreground"> · {s.errors} failed</span>
                      )}
                    </p>
                    <p className="text-xs text-muted">
                      {teamName(s.team_id)} · {formatInr(s.cost_inr)}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
            <div className="hidden md:block">
              <Table>
                <THead>
                  <tr>
                    <TH>Session</TH>
                    {!scope.teamId && <TH>Team</TH>}
                    <TH>Last activity</TH>
                    <TH align="right">Turns</TH>
                    <TH align="right">Model calls</TH>
                    <TH>Health</TH>
                    <TH align="right">Tokens</TH>
                    <TH align="right">Cost</TH>
                    <TH align="right" title="From the first call's start to the last call's start">
                      First → last call
                    </TH>
                  </tr>
                </THead>
                <tbody>
                  {rows.map((s) => (
                    <TR
                      key={`${s.team_id}:${s.session_id}`}
                      interactive
                      onClick={() => navigate(link(s))}
                    >
                      <TD>
                        <Link
                          to={link(s)}
                          onClick={(e) => e.stopPropagation()}
                          className="font-mono text-xs hover:underline"
                        >
                          {shortId(s.session_id, 18, 4)}
                        </Link>
                        {s.routes.length > 0 && (
                          <span className="block text-xs text-muted">{s.routes.join(', ')}</span>
                        )}
                      </TD>
                      {!scope.teamId && (
                        <TD className="max-w-40 truncate">{teamName(s.team_id)}</TD>
                      )}
                      <TD className="text-muted">
                        <RelativeTime iso={s.last_at} />
                      </TD>
                      <TD align="right">{formatCount(s.turns)}</TD>
                      <TD align="right">{formatCount(s.requests)}</TD>
                      <TD>
                        <span className="flex gap-1">
                          {s.errors > 0 ? (
                            <Badge tone="danger">{s.errors} failed</Badge>
                          ) : (
                            <Badge tone="success">All OK</Badge>
                          )}
                          {s.fallbacks > 0 && <Badge tone="warning">{s.fallbacks} fallback</Badge>}
                        </span>
                      </TD>
                      <TD align="right">{formatCount(s.tokens)}</TD>
                      <TD align="right">{formatInr(s.cost_inr)}</TD>
                      <TD align="right" className="text-muted">
                        {formatMs(duration(s))}
                      </TD>
                    </TR>
                  ))}
                </tbody>
              </Table>
            </div>
            <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
              <span>{pluralize(rows.length, 'conversation')} shown</span>
              {sessions.hasNextPage && (
                <Button
                  size="sm"
                  onClick={() => void sessions.fetchNextPage()}
                  loading={sessions.isFetchingNextPage}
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
