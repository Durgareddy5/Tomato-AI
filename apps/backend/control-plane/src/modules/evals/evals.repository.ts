import { newId, type EvalCase } from '@tomato/core';
import type { Queryable } from '@tomato/db';

/** Row shapes of datasets and runs (infra/migrations/011_prompts_evals.sql). */
export interface Dataset {
  id: string;
  teamId: string;
  name: string;
  description: string;
  createdAt: Date;
}

export interface DatasetVersion {
  id: string;
  datasetId: string;
  version: number;
  message: string;
  caseCount: number;
  createdBy: string;
  createdAt: Date;
}

export interface StoredCase extends Pick<EvalCase, 'name' | 'input' | 'scorer' | 'expected'> {
  id: string;
  position: number;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed';

export interface EvalRun {
  id: string;
  teamId: string;
  promptId: string;
  promptName: string;
  datasetVersionId: string;
  datasetName: string;
  datasetVersion: number;
  caseCount: number;
  promptVersionIds: string[];
  /** Version numbers, in the same order as promptVersionIds. */
  promptVersions: number[];
  models: string[];
  settings: Record<string, unknown>;
  status: RunStatus;
  error: string | null;
  createdBy: string;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  /** Results recorded so far. */
  done: number;
}

/** One (prompt version, model) cell's sums. Counts from Postgres arrive as numbers via ::int. */
export interface CellSums {
  promptVersionId: string;
  model: string;
  n: number;
  correct: number;
  errors: number;
  jsonChecked: number;
  jsonValid: number;
  latencies: number[] | null;
  promptTokens: number;
  completionTokens: number;
  /** Answered results with a gateway request id: each should have a ledger row. */
  billable: number;
}

export interface ResultRow {
  caseId: string;
  position: number;
  name: string;
  promptVersion: number;
  model: string;
  correct: boolean | null;
  validJson: boolean | null;
  detail: string | null;
  error: string | null;
  httpStatus: number | null;
  latencyMs: number | null;
  requestId: string | null;
  output: unknown;
  costInr: string | null;
}

const DATASET = `id, team_id AS "teamId", name, description, created_at AS "createdAt"`;
const DATASET_VERSION = `id, dataset_id AS "datasetId", version, message, case_count AS "caseCount",
                         created_by AS "createdBy", created_at AS "createdAt"`;

const RUN = `
  r.id, r.team_id AS "teamId", r.prompt_id AS "promptId", p.name AS "promptName",
  r.dataset_version_id AS "datasetVersionId", d.name AS "datasetName", dv.version AS "datasetVersion",
  dv.case_count AS "caseCount", r.prompt_version_ids::text[] AS "promptVersionIds",
  ARRAY(SELECT v.version FROM unnest(r.prompt_version_ids) WITH ORDINALITY u(id, i)
          JOIN platform.prompt_versions v ON v.id = u.id ORDER BY u.i) AS "promptVersions",
  r.models, r.settings, r.status, r.error, r.created_by AS "createdBy", r.created_at AS "createdAt",
  r.started_at AS "startedAt", r.finished_at AS "finishedAt",
  (SELECT count(*)::int FROM platform.eval_results x WHERE x.run_id = r.id) AS done`;
const RUN_FROM = `
  FROM platform.eval_runs r
  JOIN platform.prompts p ON p.id = r.prompt_id
  JOIN platform.eval_dataset_versions dv ON dv.id = r.dataset_version_id
  JOIN platform.eval_datasets d ON d.id = dv.dataset_id`;

export const evalsRepository = {
  // ------------------------------------------------------------ datasets ---
  async insertDataset(
    db: Queryable,
    d: { teamId: string; name: string; description: string },
  ): Promise<Dataset> {
    const { rows } = await db.query<Dataset>(
      `INSERT INTO platform.eval_datasets (id, team_id, name, description) VALUES ($1, $2, $3, $4)
       RETURNING ${DATASET}`,
      [newId(), d.teamId, d.name, d.description],
    );
    return rows[0]!;
  },

  async listDatasets(db: Queryable, teamId: string) {
    const { rows } = await db.query<Dataset & { latestVersion: number | null }>(
      `SELECT ${DATASET},
              (SELECT max(version) FROM platform.eval_dataset_versions v WHERE v.dataset_id = d.id)
                AS "latestVersion"
         FROM platform.eval_datasets d WHERE team_id = $1 ORDER BY name`,
      [teamId],
    );
    return rows;
  },

  async findDataset(
    db: Queryable,
    teamId: string,
    name: string,
    forUpdate = false,
  ): Promise<Dataset | undefined> {
    const { rows } = await db.query<Dataset>(
      `SELECT ${DATASET} FROM platform.eval_datasets WHERE team_id = $1 AND name = $2${forUpdate ? ' FOR UPDATE' : ''}`,
      [teamId, name],
    );
    return rows[0];
  },

  /** A new version with all its cases, numbered after the last; call with the dataset locked. */
  async insertDatasetVersion(
    db: Queryable,
    v: { datasetId: string; message: string; createdBy: string; cases: readonly EvalCase[] },
  ): Promise<DatasetVersion> {
    const { rows } = await db.query<DatasetVersion>(
      `INSERT INTO platform.eval_dataset_versions (id, dataset_id, version, message, case_count, created_by)
       VALUES ($1, $2,
               (SELECT coalesce(max(version), 0) + 1 FROM platform.eval_dataset_versions WHERE dataset_id = $2),
               $3, $4, $5)
       RETURNING ${DATASET_VERSION}`,
      [newId(), v.datasetId, v.message, v.cases.length, v.createdBy],
    );
    const version = rows[0]!;
    await db.query(
      `INSERT INTO platform.eval_cases (id, dataset_version_id, position, name, input, expected, scorer)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::int[], $4::text[], $5::jsonb[], $6::jsonb[], $7::text[])`,
      [
        v.cases.map(() => newId()),
        v.cases.map(() => version.id),
        v.cases.map((_c, i) => i + 1),
        v.cases.map((c) => c.name),
        v.cases.map((c) => JSON.stringify(c.input)),
        v.cases.map((c) => JSON.stringify(c.expected)),
        v.cases.map((c) => c.scorer),
      ],
    );
    return version;
  },

  async listDatasetVersions(db: Queryable, datasetId: string): Promise<DatasetVersion[]> {
    const { rows } = await db.query<DatasetVersion>(
      `SELECT ${DATASET_VERSION} FROM platform.eval_dataset_versions WHERE dataset_id = $1 ORDER BY version DESC`,
      [datasetId],
    );
    return rows;
  },

  /** The given version, or the latest when `version` is undefined. */
  async findDatasetVersion(
    db: Queryable,
    datasetId: string,
    version: number | undefined,
  ): Promise<DatasetVersion | undefined> {
    const { rows } = await db.query<DatasetVersion>(
      `SELECT ${DATASET_VERSION} FROM platform.eval_dataset_versions
        WHERE dataset_id = $1 AND ($2::int IS NULL OR version = $2)
        ORDER BY version DESC LIMIT 1`,
      [datasetId, version ?? null],
    );
    return rows[0];
  },

  async listCases(db: Queryable, datasetVersionId: string): Promise<StoredCase[]> {
    const { rows } = await db.query<StoredCase>(
      `SELECT id, position, name, input, expected, scorer
         FROM platform.eval_cases WHERE dataset_version_id = $1 ORDER BY position`,
      [datasetVersionId],
    );
    return rows;
  },

  // ---------------------------------------------------------------- runs ---
  async insertRun(
    db: Queryable,
    r: {
      teamId: string;
      promptId: string;
      datasetVersionId: string;
      promptVersionIds: string[];
      models: string[];
      settings: Record<string, unknown>;
      createdBy: string;
    },
  ): Promise<string> {
    const id = newId();
    await db.query(
      `INSERT INTO platform.eval_runs
         (id, team_id, prompt_id, dataset_version_id, prompt_version_ids, models, settings, created_by)
       VALUES ($1, $2, $3, $4, $5::uuid[], $6::text[], $7, $8)`,
      [
        id,
        r.teamId,
        r.promptId,
        r.datasetVersionId,
        r.promptVersionIds,
        r.models,
        JSON.stringify(r.settings),
        r.createdBy,
      ],
    );
    return id;
  },

  async findRun(db: Queryable, teamId: string, runId: string): Promise<EvalRun | undefined> {
    const { rows } = await db.query<EvalRun>(
      `SELECT ${RUN} ${RUN_FROM} WHERE r.team_id = $1 AND r.id = $2`,
      [teamId, runId],
    );
    return rows[0];
  },

  async listRuns(db: Queryable, teamId: string, limit = 50): Promise<EvalRun[]> {
    const { rows } = await db.query<EvalRun>(
      `SELECT ${RUN} ${RUN_FROM} WHERE r.team_id = $1 ORDER BY r.created_at DESC, r.id LIMIT $2`,
      [teamId, limit],
    );
    return rows;
  },

  /** Sums per (prompt version, model) cell; errors count as answered wrong. */
  async cellSums(db: Queryable, runId: string): Promise<CellSums[]> {
    const { rows } = await db.query<CellSums>(
      `SELECT prompt_version_id AS "promptVersionId", model,
              count(*)::int AS n,
              count(*) FILTER (WHERE correct)::int AS correct,
              count(*) FILTER (WHERE error IS NOT NULL)::int AS errors,
              count(*) FILTER (WHERE valid_json IS NOT NULL)::int AS "jsonChecked",
              count(*) FILTER (WHERE valid_json)::int AS "jsonValid",
              array_agg(latency_ms) FILTER (WHERE error IS NULL AND latency_ms IS NOT NULL) AS latencies,
              coalesce(sum(prompt_tokens), 0)::int AS "promptTokens",
              coalesce(sum(completion_tokens), 0)::int AS "completionTokens",
              count(request_id) FILTER (WHERE error IS NULL)::int AS billable
         FROM platform.eval_results WHERE run_id = $1
        GROUP BY prompt_version_id, model`,
      [runId],
    );
    return rows;
  },

  /**
   * ₹ per cell, from the ledger: the money truth (§7.3). The ledger is
   * written asynchronously, so a just-finished run can show a few seconds
   * of lag here.
   */
  async cellCosts(
    db: Queryable,
    runId: string,
  ): Promise<Array<{ promptVersionId: string; model: string; costInr: string; charged: number }>> {
    const { rows } = await db.query(
      `SELECT r.prompt_version_id AS "promptVersionId", r.model,
              sum(l.cost_inr)::numeric(38,16)::text AS "costInr",
              count(DISTINCT r.request_id)::int AS charged
         FROM platform.eval_results r
         JOIN platform.usage_ledger l ON l.request_id = r.request_id
        WHERE r.run_id = $1
        GROUP BY r.prompt_version_id, r.model`,
      [runId],
    );
    return rows;
  },

  async listResults(
    db: Queryable,
    runId: string,
    filter: { promptVersionId?: string | undefined; model?: string | undefined },
  ): Promise<ResultRow[]> {
    const { rows } = await db.query<ResultRow>(
      `SELECT c.id AS "caseId", c.position, c.name, v.version AS "promptVersion", r.model,
              r.correct, r.valid_json AS "validJson", r.detail, r.error, r.http_status AS "httpStatus",
              r.latency_ms AS "latencyMs", r.request_id AS "requestId", r.output,
              (SELECT sum(l.cost_inr)::numeric(38,16)::text FROM platform.usage_ledger l
                WHERE l.request_id = r.request_id) AS "costInr"
         FROM platform.eval_results r
         JOIN platform.eval_cases c ON c.id = r.case_id
         JOIN platform.prompt_versions v ON v.id = r.prompt_version_id
        WHERE r.run_id = $1
          AND ($2::uuid IS NULL OR r.prompt_version_id = $2)
          AND ($3::text IS NULL OR r.model = $3)
        ORDER BY v.version, r.model, c.position`,
      [runId, filter.promptVersionId ?? null, filter.model ?? null],
    );
    return rows;
  },
};
