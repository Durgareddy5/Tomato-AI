import type { Dataset, DatasetVersion, EvalRun, ResultRow, StoredCase } from './evals.repository';
import type { Cell } from './evals.service';

/** API shapes (snake_case, like the rest of the admin API). */
export const toDatasetDto = (d: Dataset & { latestVersion?: number | null }) => ({
  id: d.id,
  name: d.name,
  description: d.description,
  created_at: d.createdAt.toISOString(),
  ...(d.latestVersion !== undefined && { latest_version: d.latestVersion }),
});

export const toDatasetVersionDto = (v: DatasetVersion) => ({
  version: v.version,
  message: v.message,
  case_count: v.caseCount,
  created_by: v.createdBy,
  created_at: v.createdAt.toISOString(),
});

export const toCaseDto = (c: StoredCase) => ({
  position: c.position,
  name: c.name,
  input: c.input,
  scorer: c.scorer,
  expected: c.expected,
});

export const toRunDto = (r: EvalRun) => ({
  id: r.id,
  status: r.status,
  error: r.error,
  prompt: r.promptName,
  versions: r.promptVersions,
  models: r.models,
  dataset: r.datasetName,
  dataset_version: r.datasetVersion,
  settings: r.settings,
  progress: {
    done: r.done,
    total: r.caseCount * r.promptVersionIds.length * r.models.length,
  },
  created_by: r.createdBy,
  created_at: r.createdAt.toISOString(),
  started_at: r.startedAt?.toISOString() ?? null,
  finished_at: r.finishedAt?.toISOString() ?? null,
});

export const toCellDto = (c: Cell) => ({
  version: c.version,
  model: c.model,
  planned: c.planned,
  n: c.n,
  correct: c.correct,
  accuracy: c.accuracy,
  ci95: c.ci95,
  errors: c.errors,
  error_rate: c.errorRate,
  valid_json_rate: c.validJsonRate,
  latency_ms: { avg: c.latencyMsAvg, p95: c.latencyMsP95 },
  tokens: { prompt: c.promptTokens, completion: c.completionTokens },
  cost_inr: c.costInr,
  cost_per_case_inr: c.costPerCaseInr,
  cost_complete: c.costComplete,
  is_best: c.isBest,
  within_noise: c.withinNoise,
});

export const toResultDto = (r: ResultRow) => ({
  position: r.position,
  case: r.name,
  version: r.promptVersion,
  model: r.model,
  correct: r.correct,
  valid_json: r.validJson,
  detail: r.detail,
  error: r.error,
  http_status: r.httpStatus,
  latency_ms: r.latencyMs,
  request_id: r.requestId,
  cost_inr: r.costInr,
  output: r.output,
});
