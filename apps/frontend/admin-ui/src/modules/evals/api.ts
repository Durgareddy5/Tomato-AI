import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/api/client';
import type { Dataset, DatasetVersion, EvalCell, EvalResult, EvalRun } from '@/api/types';

const t = (teamId: string) => `/teams/${teamId}`;
const active = (s: EvalRun['status']) => s === 'queued' || s === 'running';

export const useRuns = (teamId: string | null) =>
  useQuery({
    queryKey: ['evals', teamId, 'runs'],
    queryFn: () => api.get<{ data: EvalRun[] }>(`${t(teamId!)}/evals/runs`).then((r) => r.data),
    enabled: teamId !== null,
    // While a run is going, keep its progress moving.
    refetchInterval: (q) => (q.state.data?.some((r) => active(r.status)) ? 3_000 : false),
  });

export const useRun = (teamId: string | null, runId: string) =>
  useQuery({
    queryKey: ['evals', teamId, 'run', runId],
    queryFn: () =>
      api.get<{ run: EvalRun; comparison: EvalCell[] }>(`${t(teamId!)}/evals/runs/${runId}`),
    enabled: teamId !== null,
    refetchInterval: (q) => (q.state.data && active(q.state.data.run.status) ? 2_000 : false),
  });

/**
 * Every result of a run. `done` (the run's progress) is part of the key, so the
 * list refetches exactly when more cases finish, and keeps showing the previous
 * list meanwhile instead of flashing a skeleton.
 */
export const useResults = (teamId: string | null, runId: string, done: number) =>
  useQuery({
    queryKey: ['evals', teamId, 'run', runId, 'results', done],
    queryFn: () =>
      api
        .get<{ data: EvalResult[] }>(`${t(teamId!)}/evals/runs/${runId}/results`)
        .then((r) => r.data),
    enabled: teamId !== null && done > 0,
    placeholderData: keepPreviousData,
  });

export const useDatasets = (teamId: string | null) =>
  useQuery({
    queryKey: ['evals', teamId, 'datasets'],
    queryFn: () => api.get<{ data: Dataset[] }>(`${t(teamId!)}/datasets`).then((r) => r.data),
    enabled: teamId !== null,
  });

export const useDataset = (teamId: string | null, name: string | null) =>
  useQuery({
    queryKey: ['evals', teamId, 'dataset', name],
    queryFn: () =>
      api.get<{ dataset: Dataset; versions: DatasetVersion[] }>(
        `${t(teamId!)}/datasets/${encodeURIComponent(name!)}`,
      ),
    enabled: teamId !== null && name !== null,
  });

export function useCreateRun(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: {
      prompt: string;
      versions: number[];
      models: string[];
      dataset: string;
      dataset_version?: number;
    }) => api.post<{ run: EvalRun }>(`${t(teamId)}/evals/runs`, body),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['evals', teamId] }),
  });
}

export function useCreateDataset(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (body: {
      name: string;
      description: string;
      message: string;
      cases: unknown[];
    }) => {
      const { dataset } = await api.post<{ dataset: Dataset }>(`${t(teamId)}/datasets`, {
        name: body.name,
        description: body.description,
      });
      // The first version in a second call: if it fails, the empty dataset stays and can be filled later.
      await api.post(`${t(teamId)}/datasets/${encodeURIComponent(dataset.name)}/versions`, {
        message: body.message,
        cases: body.cases,
      });
      return dataset;
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ['evals', teamId] }),
  });
}

export function useCreateDatasetVersion(teamId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ name, ...body }: { name: string; message: string; cases: unknown[] }) =>
      api.post<{ version: DatasetVersion }>(
        `${t(teamId)}/datasets/${encodeURIComponent(name)}/versions`,
        body,
      ),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['evals', teamId] }),
  });
}
