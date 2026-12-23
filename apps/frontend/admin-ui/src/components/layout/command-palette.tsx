import { Command } from 'cmdk';
import { Activity, Globe, LogOut, Monitor, Moon, Search, Sun, Users } from 'lucide-react';
import { Dialog } from 'radix-ui';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router';
import { useTeams } from '@/api/queries';
import { NAV } from '@/app/nav';
import { useScope } from '@/app/scope';
import { useTheme } from '@/app/theme';
import { useAccess, useLogout } from '@/modules/auth/useMe';

const REQUEST_ID = /^[\w.:-]{1,128}$/;
const TRACE_ID = /^[0-9a-f]{32}$/;
const TEAMS_SHOWN = 8;

/**
 * ⌘K / Ctrl+K: go anywhere, switch team, open a request by id, change theme.
 * The palette is the fast path; every action is also reachable by mouse.
 */
export function CommandPalette({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const navigate = useNavigate();
  const access = useAccess();
  const scope = useScope();
  const teams = useTeams();
  const theme = useTheme();
  const logout = useLogout();
  const [query, setQuery] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        onOpenChange(!open);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onOpenChange]);

  const run = (action: () => void) => {
    onOpenChange(false);
    setQuery('');
    action();
  };

  const q = query.trim();
  const matchingTeams = useMemo(() => {
    const needle = q.toLowerCase();
    const list = teams.data ?? [];
    return (needle ? list.filter((t) => t.name.toLowerCase().includes(needle)) : list).slice(
      0,
      TEAMS_SHOWN,
    );
  }, [teams.data, q]);

  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery('');
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="animate-fade fixed inset-0 z-50 bg-black/40 backdrop-blur-[2px]" />
        <Dialog.Content
          className="animate-in fixed top-[12dvh] left-1/2 z-50 w-[min(36rem,calc(100vw-1.5rem))] -translate-x-1/2 overflow-hidden rounded-xl border border-border bg-surface shadow-pop"
          aria-describedby={undefined}
        >
          <Dialog.Title className="sr-only">Command menu</Dialog.Title>
          <Command loop label="Command menu">
            <div className="flex items-center gap-2 border-b border-border px-4">
              <Search className="size-4 shrink-0 text-subtle" aria-hidden />
              <Command.Input
                value={query}
                onValueChange={setQuery}
                placeholder="Search pages and teams, or paste a request id…"
                className="h-12 w-full bg-transparent text-sm outline-none placeholder:text-subtle"
              />
              <kbd className="hidden rounded border border-border px-1.5 py-0.5 font-mono text-[10px] text-subtle sm:inline">
                Esc
              </kbd>
            </div>
            <Command.List className="scrollbar-thin max-h-[min(60dvh,26rem)] overflow-y-auto p-1.5">
              <Command.Empty className="px-3 py-8 text-center text-[13px] text-muted">
                Nothing matches “{q}”.
              </Command.Empty>

              {q && TRACE_ID.test(q) && (
                <Group heading="Trace">
                  <Item
                    forceMount
                    value={`trace ${q}`}
                    icon={<Activity />}
                    onSelect={() =>
                      run(() => navigate(`/traces${withParam(scope.search, 'trace_id', q)}`))
                    }
                  >
                    Find the requests of trace <code className="font-mono text-xs">{q}</code>
                  </Item>
                </Group>
              )}
              {q && !TRACE_ID.test(q) && REQUEST_ID.test(q) && q.startsWith('req_') && (
                <Group heading="Request">
                  <Item
                    forceMount
                    value={`request ${q}`}
                    icon={<Activity />}
                    onSelect={() =>
                      run(() => navigate(`/traces/${encodeURIComponent(q)}${scope.search}`))
                    }
                  >
                    Open request <code className="font-mono text-xs">{q}</code>
                  </Item>
                </Group>
              )}

              <Group heading="Go to">
                {NAV.flatMap((g) => g.items)
                  .filter((i) => !i.adminOnly || access.isPlatformAdmin)
                  .map((item) => (
                    <Item
                      key={item.to}
                      value={`go ${item.label}`}
                      keywords={[item.description]}
                      icon={<item.icon />}
                      onSelect={() => run(() => navigate(`${item.to}${scope.search}`))}
                      hint={item.description}
                    >
                      {item.label}
                    </Item>
                  ))}
              </Group>

              {(matchingTeams.length > 0 || access.isPlatformAdmin) && (
                <Group heading="Switch team">
                  {access.isPlatformAdmin && (
                    <Item
                      value="switch all teams"
                      icon={<Globe />}
                      onSelect={() => run(() => scope.setTeam(null))}
                    >
                      All teams
                    </Item>
                  )}
                  {matchingTeams.map((t) => (
                    <Item
                      key={t.id}
                      value={`switch ${t.name} ${t.id}`}
                      icon={<Users />}
                      onSelect={() => run(() => scope.setTeam(t.id))}
                      hint={t.status === 'suspended' ? 'Suspended' : undefined}
                    >
                      {t.name}
                    </Item>
                  ))}
                </Group>
              )}

              <Group heading="Preferences">
                <Item
                  value="theme light"
                  icon={<Sun />}
                  onSelect={() => run(() => theme.setChoice('light'))}
                >
                  Light theme
                </Item>
                <Item
                  value="theme dark"
                  icon={<Moon />}
                  onSelect={() => run(() => theme.setChoice('dark'))}
                >
                  Dark theme
                </Item>
                <Item
                  value="theme system"
                  icon={<Monitor />}
                  onSelect={() => run(() => theme.setChoice('system'))}
                >
                  Use system theme
                </Item>
                {!access.me.admin_token && (
                  <Item
                    value="sign out log out"
                    icon={<LogOut />}
                    onSelect={() =>
                      run(() =>
                        logout.mutate(undefined, {
                          onSettled: () => navigate('/login', { replace: true }),
                        }),
                      )
                    }
                  >
                    Sign out
                  </Item>
                )}
              </Group>
            </Command.List>
            <div className="hidden items-center gap-4 border-t border-border px-4 py-2 text-[11px] text-subtle sm:flex">
              <span>
                <Kbd>↑</Kbd> <Kbd>↓</Kbd> to move
              </span>
              <span>
                <Kbd>↵</Kbd> to open
              </span>
              <span className="ml-auto">
                <Kbd>{shortcutLabel()}</Kbd> to toggle
              </span>
            </div>
          </Command>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Group({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <Command.Group
      heading={heading}
      className="mb-1 [&_[cmdk-group-heading]]:px-2.5 [&_[cmdk-group-heading]]:pt-2 [&_[cmdk-group-heading]]:pb-1 [&_[cmdk-group-heading]]:text-[11px] [&_[cmdk-group-heading]]:font-medium [&_[cmdk-group-heading]]:tracking-wide [&_[cmdk-group-heading]]:text-subtle [&_[cmdk-group-heading]]:uppercase"
    >
      {children}
    </Command.Group>
  );
}

function Item({
  value,
  keywords,
  icon,
  hint,
  children,
  onSelect,
  forceMount,
}: {
  value: string;
  keywords?: string[];
  icon: ReactNode;
  hint?: string;
  children: ReactNode;
  onSelect: () => void;
  forceMount?: boolean;
}) {
  return (
    <Command.Item
      value={value}
      keywords={keywords}
      onSelect={onSelect}
      forceMount={forceMount}
      className="flex cursor-default items-center gap-2.5 rounded-md px-2.5 py-2 text-[13px] text-foreground outline-none select-none data-[selected=true]:bg-surface-hover [&_svg]:size-4 [&_svg]:shrink-0 [&_svg]:text-muted"
    >
      {icon}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <span className="hidden truncate text-xs text-subtle sm:inline">{hint}</span>}
    </Command.Item>
  );
}

const Kbd = ({ children }: { children: ReactNode }) => (
  <kbd className="rounded border border-border bg-surface-2 px-1 py-px font-mono text-[10px]">
    {children}
  </kbd>
);

export function shortcutLabel(): string {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.userAgent)
    ? '⌘K'
    : 'Ctrl K';
}

/** Adds one parameter to a `?…` search string. */
function withParam(search: string, key: string, value: string): string {
  const p = new URLSearchParams(search);
  p.set(key, value);
  return `?${p.toString()}`;
}
