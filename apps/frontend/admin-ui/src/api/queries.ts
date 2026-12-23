import { useQuery } from '@tanstack/react-query';
import { api } from './client';
import type { ModelInfo, Team } from './types';

/**
 * Queries shared by many pages. Keys start with the resource, then the
 * team, so a change can invalidate exactly what it touched.
 */
export const keys = {
  teams: ['teams'] as const,
  team: (id: string) => ['team', id] as const,
  models: ['models'] as const,
};

/** Teams the signed-in person can see (all of them for a platform admin). */
export function useTeams() {
  return useQuery({
    queryKey: keys.teams,
    queryFn: () => api.get<{ data: Team[] }>('/teams').then((r) => r.data),
    staleTime: 30_000,
  });
}

/** The model catalog with today's prices. It changes only with a deploy. */
export function useModels() {
  return useQuery({
    queryKey: keys.models,
    queryFn: () => api.get<{ data: ModelInfo[] }>('/models').then((r) => r.data),
    staleTime: 5 * 60_000,
  });
}
