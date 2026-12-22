import { Errors, overlaps, percentile, wilsonInterval, type EvalCase } from '@tomato/core';
import { withTransaction, type PgPool, type Queryable } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import { promptsRepository } from '../prompts/prompts.repository';
import { teamsRepository } from '../teams/teams.repository';
import { evalsRepository, type CellSums, type Dataset, type EvalRun } from './evals.repository';

/**
 * How every eval call is made (§11.2): temperature 0, no fallback (a
 * failure is the model's failure, not hidden behind another model), no
 * cache (a cached answer would measure nothing), its own route for the
 * analytics. Stored on the run so the runner and the report agree.
 */
export const EVAL_RUN_SETTINGS = {
  temperature: 0,
  fallback: 'off',
  /** As sent: never served from the cache, never written to it. */
  cache: 'no-cache, no-store',
  route: 'eval',
} as const;

/** One (prompt version, model) cell of a run's comparison. */
export interface Cell {
  version: number;
  model: string;
  planned: number;
  n: number;
  correct: number;
  accuracy: number | null;
  ci95: { low: number; high: number } | null;
  errors: number;
  errorRate: number | null;
  validJsonRate: number | null;
  latencyMsAvg: number | null;
  latencyMsP95: number | null;
  promptTokens: number;
  completionTokens: number;
  costInr: string;
  costPerCaseInr: string | null;
  /** False while the asynchronous ledger is still behind the results. */
  costComplete: boolean;
  isBest: boolean;
  /** The 95% interval overlaps the best cell's: the difference may be noise. */
  withinNoise: boolean;
}

/** Datasets (immutable versions of cases) and eval runs with their comparison (§11.2). */
export class EvalsService {
  constructor(private readonly pool: PgPool) {}

  // ------------------------------------------------------------ datasets ---
  async createDataset(
    teamId: string,
    input: { name: string; description: string },
    actor: string,
  ): Promise<Dataset> {
    try {
      return await withTransaction(this.pool, async (db) => {
        await this.teamOrThrow(db, teamId);
        const dataset = await evalsRepository.insertDataset(db, { teamId, ...input });
        await writeAudit(db, {
          actor,
          teamId,
          action: 'dataset.create',
          entity: 'eval_dataset',
          entityId: dataset.id,
          after: { name: dataset.name, description: dataset.description },
        });
        return dataset;
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw Errors.invalidRequest(
          `A dataset named "${input.name}" already exists in this team.`,
          'name',
          'dataset_exists',
        );
      }
      throw error;
    }
  }

  async listDatasets(teamId: string) {
    await this.teamOrThrow(this.pool, teamId);
    return evalsRepository.listDatasets(this.pool, teamId);
  }

  async getDataset(teamId: string, name: string) {
    const dataset = await this.datasetOrThrow(this.pool, teamId, name);
    return { dataset, versions: await evalsRepository.listDatasetVersions(this.pool, dataset.id) };
  }

  /** The JSON import: a new immutable version holding every case, numbered after the last. */
  async createDatasetVersion(
    teamId: string,
    name: string,
    input: { message: string; cases: EvalCase[] },
    actor: string,
  ) {
    return withTransaction(this.pool, async (db) => {
      const dataset = await this.datasetOrThrow(db, teamId, name, true);
      const version = await evalsRepository.insertDatasetVersion(db, {
        datasetId: dataset.id,
        message: input.message,
        createdBy: actor,
        cases: input.cases,
      });
      await writeAudit(db, {
        actor,
        teamId,
        action: 'dataset.version.create',
        entity: 'eval_dataset',
        entityId: dataset.id,
        after: {
          name,
          version: version.version,
          cases: version.caseCount,
          message: version.message,
        },
      });
      return version;
    });
  }

  async getDatasetVersion(teamId: string, name: string, version: number) {
    const dataset = await this.datasetOrThrow(this.pool, teamId, name);
    const v = await evalsRepository.findDatasetVersion(this.pool, dataset.id, version);
    if (!v) {
      throw Errors.notFound(
        `Version ${version} of dataset "${name}" not found.`,
        'version_not_found',
      );
    }
    return { version: v, cases: await evalsRepository.listCases(this.pool, v.id) };
  }

  // ---------------------------------------------------------------- runs ---
  /**
   * Queues a run of every case × prompt version × model. The eval-runner
   * picks it up (SKIP LOCKED); nothing is called here.
   */
  async createRun(
    teamId: string,
    input: {
      prompt: string;
      versions: number[];
      models: string[];
      dataset: string;
      datasetVersion?: number | undefined;
    },
    actor: string,
  ): Promise<EvalRun> {
    const runId = await withTransaction(this.pool, async (db) => {
      await this.teamOrThrow(db, teamId);
      const prompt = await promptsRepository.findByName(db, teamId, input.prompt);
      if (!prompt) {
        throw Errors.invalidRequest(
          `Prompt "${input.prompt}" not found.`,
          'prompt',
          'prompt_not_found',
        );
      }
      const found = await promptsRepository.findVersionsByNumber(db, prompt.id, input.versions);
      const byNumber = new Map(found.map((v) => [v.version, v.id]));
      const missing = input.versions.filter((v) => !byNumber.has(v));
      if (missing.length > 0) {
        throw Errors.invalidRequest(
          `Prompt "${input.prompt}" has no version ${missing.join(', ')}.`,
          'versions',
          'version_not_found',
        );
      }
      const dataset = await evalsRepository.findDataset(db, teamId, input.dataset);
      if (!dataset) {
        throw Errors.invalidRequest(
          `Dataset "${input.dataset}" not found.`,
          'dataset',
          'dataset_not_found',
        );
      }
      const dv = await evalsRepository.findDatasetVersion(db, dataset.id, input.datasetVersion);
      if (!dv) {
        throw Errors.invalidRequest(
          input.datasetVersion === undefined
            ? `Dataset "${input.dataset}" has no versions yet.`
            : `Dataset "${input.dataset}" has no version ${input.datasetVersion}.`,
          'dataset_version',
          'dataset_version_not_found',
        );
      }
      const id = await evalsRepository.insertRun(db, {
        teamId,
        promptId: prompt.id,
        datasetVersionId: dv.id,
        // In the order asked for: the report lists cells in this order.
        promptVersionIds: input.versions.map((v) => byNumber.get(v)!),
        models: input.models,
        settings: { ...EVAL_RUN_SETTINGS },
        createdBy: actor,
      });
      await writeAudit(db, {
        actor,
        teamId,
        action: 'eval.run.create',
        entity: 'eval_run',
        entityId: id,
        after: {
          prompt: input.prompt,
          versions: input.versions,
          models: input.models,
          dataset: input.dataset,
          dataset_version: dv.version,
          calls: dv.caseCount * input.versions.length * input.models.length,
        },
      });
      return id;
    });
    return (await evalsRepository.findRun(this.pool, teamId, runId))!;
  }

  async listRuns(teamId: string): Promise<EvalRun[]> {
    await this.teamOrThrow(this.pool, teamId);
    return evalsRepository.listRuns(this.pool, teamId);
  }

  /** The run and its comparison: one cell per (prompt version, model), in the order asked for. */
  async getRun(teamId: string, runId: string): Promise<{ run: EvalRun; cells: Cell[] }> {
    const run = await this.runOrThrow(teamId, runId);
    const [sums, costs] = await Promise.all([
      evalsRepository.cellSums(this.pool, runId),
      evalsRepository.cellCosts(this.pool, runId),
    ]);
    return { run, cells: compare(run, sums, costs) };
  }

  async listResults(
    teamId: string,
    runId: string,
    filter: { version?: number | undefined; model?: string | undefined },
  ) {
    const run = await this.runOrThrow(teamId, runId);
    let promptVersionId: string | undefined;
    if (filter.version !== undefined) {
      const i = run.promptVersions.indexOf(filter.version);
      if (i < 0) {
        throw Errors.invalidRequest(
          `This run did not evaluate version ${filter.version}.`,
          'version',
        );
      }
      promptVersionId = run.promptVersionIds[i];
    }
    if (filter.model !== undefined && !run.models.includes(filter.model)) {
      throw Errors.invalidRequest(`This run did not evaluate model "${filter.model}".`, 'model');
    }
    return {
      run,
      results: await evalsRepository.listResults(this.pool, runId, {
        promptVersionId,
        model: filter.model,
      }),
    };
  }

  private async runOrThrow(teamId: string, runId: string): Promise<EvalRun> {
    const run = await evalsRepository.findRun(this.pool, teamId, runId);
    if (!run) {
      await this.teamOrThrow(this.pool, teamId);
      throw Errors.notFound('Eval run not found.', 'eval_run_not_found');
    }
    return run;
  }

  private async teamOrThrow(db: Queryable, teamId: string): Promise<void> {
    if (!(await teamsRepository.findById(db, teamId))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
  }

  private async datasetOrThrow(
    db: Queryable,
    teamId: string,
    name: string,
    forUpdate = false,
  ): Promise<Dataset> {
    const dataset = await evalsRepository.findDataset(db, teamId, name, forUpdate);
    if (!dataset) {
      await this.teamOrThrow(db, teamId);
      throw Errors.notFound(`Dataset "${name}" not found.`, 'dataset_not_found');
    }
    return dataset;
  }
}

/**
 * The comparison (§11.2). Accuracy = correct / answered-or-failed: an
 * error counts as wrong, because a configuration that fails a case has not
 * passed it; the error rate is reported beside it so the two causes stay
 * apart. The best cell has the highest accuracy (ties: fewer errors, then
 * lower ₹); a cell whose 95% interval overlaps the best one's is "within
 * noise": the data cannot tell them apart.
 */
export function compare(
  run: Pick<EvalRun, 'promptVersionIds' | 'promptVersions' | 'models' | 'caseCount'>,
  sums: readonly CellSums[],
  costs: ReadonlyArray<{
    promptVersionId: string;
    model: string;
    costInr: string;
    charged: number;
  }>,
): Cell[] {
  const key = (versionId: string, model: string) => `${versionId}\u0000${model}`;
  const sumOf = new Map(sums.map((s) => [key(s.promptVersionId, s.model), s]));
  const costOf = new Map(costs.map((c) => [key(c.promptVersionId, c.model), c]));

  const cells: Cell[] = [];
  run.promptVersionIds.forEach((versionId, i) => {
    for (const model of run.models) {
      const s = sumOf.get(key(versionId, model));
      const c = costOf.get(key(versionId, model));
      const n = s?.n ?? 0;
      const latencies = s?.latencies ?? [];
      const costInr = c?.costInr ?? '0';
      cells.push({
        version: run.promptVersions[i]!,
        model,
        planned: run.caseCount,
        n,
        correct: s?.correct ?? 0,
        accuracy: n > 0 ? round4((s?.correct ?? 0) / n) : null,
        ci95: wilsonInterval(s?.correct ?? 0, n),
        errors: s?.errors ?? 0,
        errorRate: n > 0 ? round4((s?.errors ?? 0) / n) : null,
        validJsonRate: s && s.jsonChecked > 0 ? round4(s.jsonValid / s.jsonChecked) : null,
        latencyMsAvg:
          latencies.length > 0
            ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length)
            : null,
        latencyMsP95: percentile(latencies, 0.95),
        promptTokens: s?.promptTokens ?? 0,
        completionTokens: s?.completionTokens ?? 0,
        costInr,
        // Display figure: the exact total is costInr.
        costPerCaseInr: n > 0 ? (Number(costInr) / n).toFixed(6) : null,
        costComplete: (c?.charged ?? 0) >= (s?.billable ?? 0),
        isBest: false,
        withinNoise: false,
      });
    }
  });

  const scored = cells.filter((c) => c.n > 0);
  const best = scored.reduce<Cell | undefined>((b, c) => (!b || better(c, b) ? c : b), undefined);
  if (best) {
    best.isBest = true;
    for (const c of scored) c.withinNoise = c === best || overlaps(c.ci95, best.ci95);
  }
  return cells;
}

function better(a: Cell, b: Cell): boolean {
  if (a.accuracy! !== b.accuracy!) return a.accuracy! > b.accuracy!;
  if (a.errorRate! !== b.errorRate!) return a.errorRate! < b.errorRate!;
  return Number(a.costInr) < Number(b.costInr);
}

const round4 = (x: number) => Math.round(x * 10_000) / 10_000;
