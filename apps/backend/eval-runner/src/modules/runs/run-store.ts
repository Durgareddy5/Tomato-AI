import {
  newId,
  type EvalCaseInput,
  type PromptConfig,
  type PromptVariable,
  type ScorableCase,
} from '@tomato/core';
import type { Queryable } from '@tomato/db';

/** A run this runner has claimed (status running, heartbeat fresh). */
export interface ClaimedRun {
  id: string;
  teamId: string;
  datasetVersionId: string;
  promptVersionIds: string[];
  models: string[];
  settings: { temperature?: number };
}

/** A case as stored: its scorer and expectation stay paired (ScorableCase). */
export type RunCase = ScorableCase & {
  id: string;
  position: number;
  name: string;
  input: EvalCaseInput;
};

export interface RunPromptVersion {
  id: string;
  version: number;
  template: string;
  variables: PromptVariable[];
  config: PromptConfig;
}

/** One result row (platform.eval_results); `error` set means the case was not answered. */
export interface ResultInput {
  runId: string;
  caseId: string;
  promptVersionId: string;
  model: string;
  requestId: string | null;
  httpStatus: number | null;
  output: unknown;
  correct: boolean | null;
  validJson: boolean | null;
  detail: string | null;
  error: string | null;
  latencyMs: number | null;
  promptTokens: number | null;
  completionTokens: number | null;
}

export interface RunStore {
  claim(staleMs: number): Promise<ClaimedRun | undefined>;
  cases(datasetVersionId: string): Promise<RunCase[]>;
  promptVersions(ids: readonly string[]): Promise<RunPromptVersion[]>;
  /** Cells already recorded (`caseId|versionId|model`): a resumed run skips them. */
  doneCells(runId: string): Promise<Set<string>>;
  insertResult(r: ResultInput): Promise<void>;
  /** False when the run is no longer ours (finished, or taken over and finished elsewhere). */
  heartbeat(runId: string): Promise<boolean>;
  finish(runId: string, status: 'succeeded' | 'failed', error?: string): Promise<void>;
  /** Back to the queue (graceful shutdown): another runner resumes it at once. */
  release(runId: string): Promise<void>;
}

export const cellKey = (caseId: string, versionId: string, model: string) =>
  `${caseId}|${versionId}|${model}`;

const clip = (s: string | null, max: number) => (s === null ? null : s.slice(0, max));

/** RunStore over Postgres (infra/migrations/011_prompts_evals.sql). */
export class PgRunStore implements RunStore {
  constructor(
    private readonly db: Queryable,
    /** Only this team's runs: a runner dedicated to one team (and tests on a shared database). */
    private readonly options: { teamId?: string } = {},
  ) {}

  /**
   * The oldest queued run, or a running one whose runner stopped sending
   * heartbeats. FOR UPDATE SKIP LOCKED: concurrent runners never claim the
   * same run, and never wait on each other.
   */
  async claim(staleMs: number): Promise<ClaimedRun | undefined> {
    const { rows } = await this.db.query<ClaimedRun>(
      `UPDATE platform.eval_runs r
          SET status = 'running', started_at = coalesce(r.started_at, now()), heartbeat_at = now()
        WHERE r.id = (
          SELECT id FROM platform.eval_runs
           WHERE (status = 'queued'
                  OR (status = 'running' AND heartbeat_at < now() - make_interval(secs => $1::float8 / 1000)))
             AND ($2::uuid IS NULL OR team_id = $2)
           ORDER BY created_at, id
           LIMIT 1
           FOR UPDATE SKIP LOCKED)
      RETURNING r.id, r.team_id AS "teamId", r.dataset_version_id AS "datasetVersionId",
                r.prompt_version_ids::text[] AS "promptVersionIds", r.models, r.settings`,
      [staleMs, this.options.teamId ?? null],
    );
    return rows[0];
  }

  async cases(datasetVersionId: string): Promise<RunCase[]> {
    const { rows } = await this.db.query<RunCase>(
      `SELECT id, position, name, input, expected, scorer
         FROM platform.eval_cases WHERE dataset_version_id = $1 ORDER BY position`,
      [datasetVersionId],
    );
    return rows;
  }

  async promptVersions(ids: readonly string[]): Promise<RunPromptVersion[]> {
    const { rows } = await this.db.query<RunPromptVersion>(
      `SELECT id, version, template, variables, config
         FROM platform.prompt_versions WHERE id = ANY($1::uuid[])`,
      [ids],
    );
    return rows;
  }

  async doneCells(runId: string): Promise<Set<string>> {
    const { rows } = await this.db.query<{ caseId: string; versionId: string; model: string }>(
      `SELECT case_id AS "caseId", prompt_version_id AS "versionId", model
         FROM platform.eval_results WHERE run_id = $1`,
      [runId],
    );
    return new Set(rows.map((r) => cellKey(r.caseId, r.versionId, r.model)));
  }

  /** Idempotent: a cell is recorded once, whoever records it first (a resumed run, a slow old runner). */
  async insertResult(r: ResultInput): Promise<void> {
    await this.db.query(
      `INSERT INTO platform.eval_results
         (id, run_id, case_id, prompt_version_id, model, request_id, http_status, output,
          correct, valid_json, detail, error, latency_ms, prompt_tokens, completion_tokens)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
       ON CONFLICT (run_id, case_id, prompt_version_id, model) DO NOTHING`,
      [
        newId(),
        r.runId,
        r.caseId,
        r.promptVersionId,
        r.model,
        r.requestId,
        r.httpStatus,
        r.output === undefined ? null : JSON.stringify(r.output),
        r.correct,
        r.validJson,
        clip(r.detail, 1000),
        clip(r.error, 1000),
        r.latencyMs,
        r.promptTokens,
        r.completionTokens,
      ],
    );
  }

  async heartbeat(runId: string): Promise<boolean> {
    const { rowCount } = await this.db.query(
      `UPDATE platform.eval_runs SET heartbeat_at = now() WHERE id = $1 AND status = 'running'`,
      [runId],
    );
    return (rowCount ?? 0) > 0;
  }

  async finish(runId: string, status: 'succeeded' | 'failed', error?: string): Promise<void> {
    await this.db.query(
      `UPDATE platform.eval_runs SET status = $2, error = $3, finished_at = now(), heartbeat_at = now()
        WHERE id = $1 AND status = 'running'`,
      [runId, status, clip(error ?? null, 1000)],
    );
  }

  async release(runId: string): Promise<void> {
    await this.db.query(
      `UPDATE platform.eval_runs SET status = 'queued', heartbeat_at = NULL
        WHERE id = $1 AND status = 'running'`,
      [runId],
    );
  }
}
