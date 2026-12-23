import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router';
import { useTeams } from '@/api/queries';
import type { WindowName } from '@/api/types';
import { useAccess } from '@/modules/auth/useMe';

export const WINDOWS: ReadonlyArray<{ value: WindowName; label: string; long: string }> = [
  { value: '15m', label: '15m', long: 'Last 15 minutes' },
  { value: '1h', label: '1h', long: 'Last hour' },
  { value: '24h', label: '24h', long: 'Last 24 hours' },
  { value: '7d', label: '7d', long: 'Last 7 days' },
];
const WINDOW_SET = new Set<string>(WINDOWS.map((w) => w.value));
export const DEFAULT_WINDOW: WindowName = '24h';

export interface Scope {
  /** The team being looked at; null = every team (platform admins only). */
  teamId: string | null;
  teamName: string | null;
  window: WindowName;
  setTeam: (teamId: string | null) => void;
  setWindow: (window: WindowName) => void;
  /** `?team=…&window=…`, for links that keep the scope. */
  search: string;
}

/**
 * The scope lives in the URL (?team=&window=), so a view can be shared by
 * link and survives a reload. A member always has a team: theirs, or the
 * first one; a URL naming a team they are not in falls back the same way
 * (the server would refuse it anyway).
 */
export function useScope(): Scope {
  const access = useAccess();
  const [params, setParams] = useSearchParams();
  const teams = access.me.teams;
  const allTeams = useTeams().data;

  const rawTeam = params.get('team');
  const rawWindow = params.get('window');

  const teamId = useMemo(() => {
    if (access.isPlatformAdmin) return rawTeam && isUuid(rawTeam) ? rawTeam : null;
    if (rawTeam && teams.some((t) => t.id === rawTeam)) return rawTeam;
    return teams[0]?.id ?? null;
  }, [access.isPlatformAdmin, rawTeam, teams]);

  const window: WindowName =
    rawWindow && WINDOW_SET.has(rawWindow) ? (rawWindow as WindowName) : DEFAULT_WINDOW;

  const update = useCallback(
    (key: 'team' | 'window', value: string | null) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          if (value === null) next.delete(key);
          else next.set(key, value);
          // Paging belongs to the old scope.
          next.delete('cursor');
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  const search = useMemo(() => scopeSearch(teamId, window), [teamId, window]);

  return {
    teamId,
    teamName: teamId
      ? (allTeams?.find((t) => t.id === teamId)?.name ??
        teams.find((t) => t.id === teamId)?.name ??
        null)
      : null,
    window,
    setTeam: (id) => update('team', id),
    setWindow: (w) => update('window', w === DEFAULT_WINDOW ? null : w),
    search,
  };
}

export function scopeSearch(teamId: string | null, window: WindowName = DEFAULT_WINDOW): string {
  const p = new URLSearchParams();
  if (teamId) p.set('team', teamId);
  if (window !== DEFAULT_WINDOW) p.set('window', window);
  const s = p.toString();
  return s ? `?${s}` : '';
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);
