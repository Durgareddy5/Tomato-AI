import { useInfiniteQuery } from '@tanstack/react-query';
import { ChevronRight, ScrollText } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/api/client';
import type { AuditEntry, AuditResponse } from '@/api/types';
import { RelativeTime } from '@/components/domain/time';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { EmptyState, ErrorState, SkeletonRows } from '@/components/ui/feedback';
import { cn } from '@/utils/cn';
import { diffFields } from '@/utils/diff';
import { initials, shortId } from '@/utils/format';

/** Who acted, in words: a person, the admin token, the eval hook or a script. */
function actorLabel(e: AuditEntry): string {
  if (e.actor_name) return e.actor_name;
  if (e.actor === 'admin_token') return 'Admin token';
  if (e.actor === 'eval_hook') return 'Eval hook';
  if (e.actor.startsWith('script:')) return `Script ${e.actor.slice('script:'.length)}`;
  return e.actor;
}

/** Every action the control plane records, in words; an unknown one shows as recorded. */
const ACTIONS: Record<string, string> = {
  'team.create': 'created the team',
  'team.status': 'changed the team status',
  'api_key.create': 'issued an API key',
  'api_key.update': 'changed an API key',
  'api_key.revoke': 'revoked an API key',
  'budget.set': 'set a budget',
  'budget.delete': 'removed a budget',
  'routing.set': 'set a routing policy',
  'routing.delete': 'removed a routing policy',
  'guardrails.update': 'changed guardrails',
  'cache.update': 'changed cache defaults',
  'cache.rule.put': 'set a cache rule',
  'cache.rule.delete': 'removed a cache rule',
  'cache.purge': 'purged the cache',
  'prompt.create': 'created a prompt',
  'prompt.version.create': 'added a prompt version',
  'prompt.label.move': 'moved a prompt label',
  'dataset.create': 'created a dataset',
  'dataset.version.create': 'added a dataset version',
  'eval.run.create': 'started an eval run',
};
export const describeAction = (action: string) => ACTIONS[action] ?? action;
export const KNOWN_ACTIONS = Object.keys(ACTIONS);

export function AuditList({
  teamId,
  action,
  showTeam = false,
}: {
  teamId?: string | null;
  action?: string;
  showTeam?: boolean;
}) {
  const query = { team_id: teamId ?? undefined, action: action || undefined, limit: 50 };
  const audit = useInfiniteQuery({
    queryKey: ['audit', query],
    queryFn: ({ pageParam }) =>
      api.get<AuditResponse>('/audit', { ...query, cursor: pageParam ?? undefined }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.next_cursor,
  });
  const rows = audit.data?.pages.flatMap((p) => p.data) ?? [];

  return (
    <Card className="overflow-hidden">
      {audit.isPending ? (
        <SkeletonRows rows={8} />
      ) : audit.error ? (
        <ErrorState error={audit.error} onRetry={() => void audit.refetch()} />
      ) : rows.length === 0 ? (
        <EmptyState
          icon={<ScrollText />}
          title="No changes recorded"
          description="Every change made through the console or the API appears here."
        />
      ) : (
        <>
          <ol className="divide-y divide-border">
            {rows.map((e) => (
              <AuditRow key={e.id} entry={e} showTeam={showTeam} />
            ))}
          </ol>
          <div className="flex items-center justify-between border-t border-border px-4 py-3 text-xs text-muted sm:px-5">
            <span>{rows.length} entries shown</span>
            {audit.hasNextPage && (
              <Button
                size="sm"
                onClick={() => void audit.fetchNextPage()}
                loading={audit.isFetchingNextPage}
              >
                Load more
              </Button>
            )}
          </div>
        </>
      )}
    </Card>
  );
}

function AuditRow({ entry: e, showTeam }: { entry: AuditEntry; showTeam: boolean }) {
  const [open, setOpen] = useState(false);
  const changes = diffFields(e.before, e.after);
  const expandable = changes.length > 0;
  return (
    <li>
      <button
        type="button"
        disabled={!expandable}
        onClick={() => setOpen((o) => !o)}
        aria-expanded={expandable ? open : undefined}
        className={cn(
          'flex w-full items-start gap-3 px-4 py-3 text-left sm:px-5',
          expandable && 'hover:bg-surface-hover/60',
        )}
      >
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-full bg-surface-2 text-[11px] font-semibold text-muted">
          {initials(actorLabel(e))}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-[13px]">
            <span className="font-medium">{actorLabel(e)}</span> {describeAction(e.action)}
            {e.entity_id && (
              <span className="ml-1.5 font-mono text-xs text-muted">
                {shortId(e.entity_id, 8, 4)}
              </span>
            )}
          </span>
          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <RelativeTime iso={e.at} />
            <Badge className="font-mono">{e.action}</Badge>
            {showTeam && e.team_id && (
              <Link
                to={`/teams/${e.team_id}?team=${e.team_id}`}
                onClick={(ev) => ev.stopPropagation()}
                className="hover:text-foreground hover:underline"
              >
                {e.team_name ?? shortId(e.team_id, 8, 4)}
              </Link>
            )}
            {e.actor_email && <span className="hidden sm:inline">{e.actor_email}</span>}
          </span>
        </span>
        {expandable && (
          <ChevronRight
            className={cn(
              'mt-1 size-4 shrink-0 text-subtle transition-transform',
              open && 'rotate-90',
            )}
            aria-hidden
          />
        )}
      </button>
      {open && expandable && (
        <div className="px-4 pb-4 sm:pl-15 sm:pr-5">
          <table className="w-full table-fixed border-collapse overflow-hidden rounded-lg border border-border text-xs">
            <thead className="bg-surface-2/70 text-left text-muted">
              <tr>
                <th className="w-1/4 px-3 py-1.5 font-medium">Field</th>
                <th className="px-3 py-1.5 font-medium">Before</th>
                <th className="px-3 py-1.5 font-medium">After</th>
              </tr>
            </thead>
            <tbody>
              {changes.map((c) => (
                <tr key={c.path} className="border-t border-border align-top">
                  <td className="px-3 py-1.5 font-mono break-all">{c.path}</td>
                  <td className="px-3 py-1.5 font-mono break-all text-danger-foreground">
                    {c.before === undefined ? (
                      <span className="text-subtle">—</span>
                    ) : (
                      show(c.before)
                    )}
                  </td>
                  <td className="px-3 py-1.5 font-mono break-all text-success-foreground">
                    {c.after === undefined ? <span className="text-subtle">—</span> : show(c.after)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </li>
  );
}

const show = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));
