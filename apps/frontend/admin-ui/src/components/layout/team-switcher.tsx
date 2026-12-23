import { Command } from 'cmdk';
import { Check, ChevronsUpDown, Globe, Users } from 'lucide-react';
import { Popover } from 'radix-ui';
import { useMemo, useState } from 'react';
import { useTeams } from '@/api/queries';
import { useScope } from '@/app/scope';
import { Badge } from '@/components/ui/badge';
import { ROLE_LABEL, useAccess } from '@/modules/auth/useMe';
import { cn } from '@/utils/cn';

const SHOWN = 50;

/**
 * Which team the console looks at. A searchable list, because a platform
 * admin may see hundreds of teams; only the first matches render.
 */
export function TeamSwitcher({ className }: { className?: string }) {
  const access = useAccess();
  const scope = useScope();
  const teams = useTeams();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');

  const options = useMemo(() => {
    const list = (teams.data ?? []).map((t) => ({
      id: t.id,
      name: t.name,
      status: t.status,
      role: access.roleOf(t.id),
    }));
    // Your own teams first, then by name.
    list.sort(
      (a, b) => Number(b.role !== null) - Number(a.role !== null) || a.name.localeCompare(b.name),
    );
    const q = query.trim().toLowerCase();
    const matched = q
      ? list.filter((t) => t.name.toLowerCase().includes(q) || t.id.startsWith(q))
      : list;
    return { shown: matched.slice(0, SHOWN), total: matched.length };
  }, [teams.data, query, access]);

  const label = scope.teamId ? (scope.teamName ?? 'Team') : 'All teams';
  const choose = (id: string | null) => {
    scope.setTeam(id);
    setOpen(false);
    setQuery('');
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger
        className={cn(
          'inline-flex h-8 min-w-0 items-center gap-2 rounded-lg border border-border bg-surface px-2.5 text-[13px] font-medium shadow-card transition-colors hover:border-border-strong',
          className,
        )}
        aria-label={`Team: ${label}. Change team`}
      >
        {scope.teamId ? (
          <Users className="size-4 shrink-0 text-muted" aria-hidden />
        ) : (
          <Globe className="size-4 shrink-0 text-muted" aria-hidden />
        )}
        <span className="max-w-[10rem] truncate sm:max-w-[14rem]">{label}</span>
        <ChevronsUpDown className="size-3.5 shrink-0 text-subtle" aria-hidden />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          align="start"
          sideOffset={6}
          collisionPadding={8}
          className="animate-in z-50 w-[min(22rem,calc(100vw-1rem))] overflow-hidden rounded-lg border border-border bg-surface shadow-pop"
        >
          <Command shouldFilter={false} loop label="Choose a team">
            <div className="border-b border-border px-3">
              <Command.Input
                value={query}
                onValueChange={setQuery}
                placeholder="Find a team…"
                className="h-10 w-full bg-transparent text-[13px] outline-none placeholder:text-subtle"
              />
            </div>
            <Command.List className="scrollbar-thin max-h-80 overflow-y-auto p-1">
              {teams.isLoading && (
                <Command.Loading>
                  <p className="px-2 py-3 text-[13px] text-muted">Loading teams…</p>
                </Command.Loading>
              )}
              <Command.Empty className="px-2 py-6 text-center text-[13px] text-muted">
                No team matches.
              </Command.Empty>
              {access.isPlatformAdmin && !query && (
                <Command.Item value="__all" onSelect={() => choose(null)} className={ITEM}>
                  <Globe className="size-4 text-muted" />
                  <span className="flex-1">All teams</span>
                  {!scope.teamId && <Check className="size-3.5 text-primary" />}
                </Command.Item>
              )}
              {options.shown.map((t) => (
                <Command.Item
                  key={t.id}
                  value={t.id}
                  onSelect={() => choose(t.id)}
                  className={ITEM}
                >
                  <span className="min-w-0 flex-1 truncate">{t.name}</span>
                  {t.status === 'suspended' && <Badge tone="warning">Suspended</Badge>}
                  {t.role && <Badge>{ROLE_LABEL[t.role]}</Badge>}
                  {scope.teamId === t.id && <Check className="size-3.5 shrink-0 text-primary" />}
                </Command.Item>
              ))}
              {options.total > SHOWN && (
                <p className="px-2 py-2 text-xs text-subtle">
                  Showing {SHOWN} of {options.total}. Type to narrow the list.
                </p>
              )}
            </Command.List>
          </Command>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

const ITEM =
  'flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-[13px] outline-none select-none data-[selected=true]:bg-surface-hover';
