import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/api/client';
import type { Prompt, PromptDetail, PromptVariable, PromptVersion } from '@/api/types';

const base = (teamId: string) => `/teams/${teamId}/prompts`;
const one = (teamId: string, name: string) => `${base(teamId)}/${encodeURIComponent(name)}`;

export const promptKeys = {
  list: (teamId: string) => ['prompts', teamId] as const,
  detail: (teamId: string, name: string) => ['prompts', teamId, name] as const,
  version: (teamId: string, name: string, v: number) => ['prompts', teamId, name, 'v', v] as const,
};

export const usePrompts = (teamId: string | null) =>
  useQuery({
    queryKey: promptKeys.list(teamId ?? ''),
    queryFn: () => api.get<{ data: Prompt[] }>(base(teamId!)).then((r) => r.data),
    enabled: teamId !== null,
  });

export const usePrompt = (teamId: string | null, name: string) =>
  useQuery({
    queryKey: promptKeys.detail(teamId ?? '', name),
    queryFn: () => api.get<PromptDetail>(one(teamId!, name)),
    enabled: teamId !== null,
  });

export const usePromptVersion = (teamId: string | null, name: string, version: number | null) =>
  useQuery({
    queryKey: promptKeys.version(teamId ?? '', name, version ?? 0),
    queryFn: () =>
      api
        .get<{ version: PromptVersion }>(`${one(teamId!, name)}/versions/${version}`)
        .then((r) => r.version),
    enabled: teamId !== null && version !== null,
    // A version never changes; only its labels do (refetched with the prompt).
    staleTime: 60_000,
  });

export function useCreatePrompt(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: { name: string; description: string }) =>
      api.post<{ prompt: Prompt }>(base(teamId), body),
    onSuccess: () => qc.invalidateQueries({ queryKey: promptKeys.list(teamId) }),
  });
}

export interface NewVersionBody {
  template: string;
  variables: PromptVariable[];
  config: Record<string, unknown>;
  message: string;
}

export function useCreateVersion(teamId: string, name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: NewVersionBody) =>
      api.post<{ version: PromptVersion }>(`${one(teamId, name)}/versions`, body),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: promptKeys.detail(teamId, name) }),
        qc.invalidateQueries({ queryKey: ['audit'] }),
      ]),
  });
}

export function useMoveLabel(teamId: string, name: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      label,
      ...body
    }: {
      label: string;
      version: number;
      reason: string;
      eval_run_id?: string;
    }) =>
      api.put<{ label: string; version: number; changed: boolean; labels: Record<string, number> }>(
        `${one(teamId, name)}/labels/${encodeURIComponent(label)}`,
        body,
      ),
    onSuccess: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ['prompts', teamId] }),
        qc.invalidateQueries({ queryKey: ['audit'] }),
      ]),
  });
}
