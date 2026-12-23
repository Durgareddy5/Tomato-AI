import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/api/client';
import { keys } from '@/api/queries';
import type {
  ApiKey,
  BudgetsResponse,
  CachePolicy,
  CacheScope,
  Guardrails,
  Member,
  RoutingEntry,
  RoutingPolicy,
  RoutingShadow,
  RoutingStrategy,
  Team,
  TeamDetail,
} from '@/api/types';

/** Everything about one team lives under ['team', id], so one invalidation refreshes the page. */
const k = {
  detail: (id: string) => [...keys.team(id), 'detail'] as const,
  budgets: (id: string) => [...keys.team(id), 'budgets'] as const,
  routing: (id: string) => [...keys.team(id), 'routing'] as const,
  guardrails: (id: string) => [...keys.team(id), 'guardrails'] as const,
  cache: (id: string) => [...keys.team(id), 'cache'] as const,
  members: (id: string) => [...keys.team(id), 'members'] as const,
};

export const useTeam = (id: string) =>
  useQuery({ queryKey: k.detail(id), queryFn: () => api.get<TeamDetail>(`/teams/${id}`) });

export const useBudgets = (id: string) =>
  useQuery({
    queryKey: k.budgets(id),
    queryFn: () => api.get<BudgetsResponse>(`/teams/${id}/budgets`),
  });

export const useRouting = (id: string) =>
  useQuery({
    queryKey: k.routing(id),
    queryFn: () => api.get<{ data: RoutingPolicy[] }>(`/teams/${id}/routing`).then((r) => r.data),
  });

export const useGuardrails = (id: string) =>
  useQuery({
    queryKey: k.guardrails(id),
    queryFn: () => api.get<Guardrails>(`/teams/${id}/guardrails`),
  });

export const useCachePolicy = (id: string) =>
  useQuery({ queryKey: k.cache(id), queryFn: () => api.get<CachePolicy>(`/teams/${id}/cache`) });

export const useMembers = (id: string) =>
  useQuery({
    queryKey: k.members(id),
    queryFn: () => api.get<{ data: Member[] }>(`/teams/${id}/members`).then((r) => r.data),
  });

/** A mutation that refreshes the team (and the audit log) when it succeeds. */
function useTeamMutation<TVars, TResult>(teamId: string, fn: (vars: TVars) => Promise<TResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.team(teamId) }),
        qc.invalidateQueries({ queryKey: ['audit'] }),
      ]);
    },
  });
}

export interface IssuedKey {
  api_key: string;
  key: ApiKey;
}

export function useCreateTeam() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string }) => api.post<{ team: Team } & IssuedKey>('/teams', body),
    onSuccess: () => qc.invalidateQueries({ queryKey: keys.teams }),
  });
}

export function useSetTeamStatus(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (status: Team['status']) =>
      api.patch<{ team: Team }>(`/teams/${teamId}`, { status }),
    onSuccess: async () => {
      await Promise.all([
        qc.invalidateQueries({ queryKey: keys.team(teamId) }),
        qc.invalidateQueries({ queryKey: keys.teams }),
        qc.invalidateQueries({ queryKey: ['audit'] }),
      ]);
    },
  });
}

export const useIssueKey = (teamId: string) =>
  useTeamMutation(teamId, (body: { name?: string; rpm?: number }) =>
    api.post<IssuedKey>(`/teams/${teamId}/keys`, body),
  );

export const useUpdateKey = (teamId: string) =>
  useTeamMutation(teamId, ({ id, ...body }: { id: string; name?: string; rpm?: number }) =>
    api.patch<{ key: ApiKey }>(`/keys/${id}`, body),
  );

export const useRevokeKey = (teamId: string) =>
  useTeamMutation(teamId, (id: string) => api.post<{ key: ApiKey }>(`/keys/${id}/revoke`));

export const usePutBudget = (teamId: string) =>
  useTeamMutation(
    teamId,
    ({
      period,
      ...body
    }: {
      period: 'daily' | 'monthly';
      limit_inr: string | null;
      limit_tokens: string | null;
      warn_pct: number;
    }) => api.put(`/teams/${teamId}/budgets/${period}`, body),
  );

export const useDeleteBudget = (teamId: string) =>
  useTeamMutation(teamId, (period: 'daily' | 'monthly') =>
    api.delete(`/teams/${teamId}/budgets/${period}`),
  );

export interface RoutingBody {
  strategy: RoutingStrategy;
  timeout_ms: number;
  entries: Array<
    Pick<RoutingEntry, 'provider' | 'model' | 'weight'> & { role: 'primary' | 'fallback' }
  >;
  shadow: RoutingShadow | null;
}

const routePath = (teamId: string, route: string | null) =>
  `/teams/${teamId}/routing${route ? `/${encodeURIComponent(route)}` : ''}`;

export const usePutRouting = (teamId: string) =>
  useTeamMutation(teamId, ({ route, body }: { route: string | null; body: RoutingBody }) =>
    api.put<{ policy: RoutingPolicy }>(routePath(teamId, route), body),
  );

export const useDeleteRouting = (teamId: string) =>
  useTeamMutation(teamId, (route: string | null) => api.delete(routePath(teamId, route)));

export const useUpdateGuardrails = (teamId: string) =>
  useTeamMutation(teamId, (body: Partial<Guardrails>) =>
    api.patch<Guardrails>(`/teams/${teamId}/guardrails`, body),
  );

export const useUpdateCache = (teamId: string) =>
  useTeamMutation(teamId, (body: Partial<Pick<CachePolicy, 'enabled' | 'threshold' | 'ttl_s'>>) =>
    api.patch<CachePolicy>(`/teams/${teamId}/cache`, body),
  );

export const usePutCacheRule = (teamId: string) =>
  useTeamMutation(
    teamId,
    ({
      route,
      ...body
    }: {
      route: string;
      scope: CacheScope;
      threshold: number | null;
      ttl_s: number | null;
    }) => api.put<CachePolicy>(`/teams/${teamId}/cache/rules/${encodeURIComponent(route)}`, body),
  );

export const useDeleteCacheRule = (teamId: string) =>
  useTeamMutation(teamId, (route: string) =>
    api.delete<CachePolicy>(`/teams/${teamId}/cache/rules/${encodeURIComponent(route)}`),
  );

export const usePurgeCache = (teamId: string) =>
  useTeamMutation(teamId, () => api.post<{ deleted: number }>(`/teams/${teamId}/cache/purge`));
