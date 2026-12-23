import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError } from '@/api/client';
import type { Me, TeamRole } from '@/api/types';

export const ME_KEY = ['me'] as const;

/** The signed-in person, or null when signed out (a 401 is an answer, not an error). */
export function useMe() {
  return useQuery({
    queryKey: ME_KEY,
    queryFn: async (): Promise<Me | null> => {
      try {
        return await api.get<Me>('/auth/me');
      } catch (e) {
        if (e instanceof ApiError && e.status === 401) return null;
        throw e;
      }
    },
    staleTime: 60_000,
    // Roles can change at any moment; the server checks every request anyway.
    refetchOnWindowFocus: true,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { email: string; password: string }) => api.post<Me>('/auth/login', body),
    onSuccess: (me) => {
      // Nothing cached under another person may show to this one.
      qc.clear();
      qc.setQueryData(ME_KEY, me);
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<void>('/auth/logout'),
    onSettled: () => {
      qc.clear();
      qc.setQueryData(ME_KEY, null);
    },
  });
}

export type AccessLevel = 'manage' | 'read';

/**
 * What the signed-in person may do: the same rule as the control plane's
 * (auth.model.ts), used only to hide controls. The server decides.
 */
export interface Access {
  me: Me;
  isPlatformAdmin: boolean;
  roleOf: (teamId: string) => TeamRole | null;
  can: (teamId: string, level: AccessLevel) => boolean;
  displayName: string;
}

export function accessOf(me: Me): Access {
  const roles = new Map(me.teams.map((t) => [t.id, t.role]));
  const isPlatformAdmin = me.platform_admin;
  return {
    me,
    isPlatformAdmin,
    roleOf: (teamId) => roles.get(teamId) ?? null,
    can: (teamId, level) => {
      if (isPlatformAdmin) return true;
      const role = roles.get(teamId);
      if (!role) return false;
      return level === 'read' || role === 'owner' || role === 'admin';
    },
    displayName: me.user?.name ?? (me.admin_token ? 'Admin token' : 'Unknown'),
  };
}

/** For components below the signed-in guard. */
export function useAccess(): Access {
  const { data } = useMe();
  if (!data) throw new Error('useAccess outside the signed-in area');
  return accessOf(data);
}

export const ROLE_LABEL: Record<TeamRole, string> = {
  owner: 'Owner',
  admin: 'Admin',
  viewer: 'Viewer',
};
