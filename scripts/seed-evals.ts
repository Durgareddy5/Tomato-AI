/**
 * Seeds the prompt registry and the eval datasets from evaluation/ (§11):
 *
 *   pnpm db:seed:evals [team=refund-agent]
 *
 * - evaluation/prompts/*.json: a prompt, its versions in order, its labels.
 * - evaluation/datasets/*.json: a dataset; a new version whenever the
 *   file's cases differ from the latest stored version.
 *
 * Idempotent: run it again and nothing changes. Versions are immutable, so
 * a file whose stored version differs is reported, never overwritten (add
 * a new version to the file instead). A label already set is left alone:
 * someone may have promoted since. Goes through the control plane's
 * services: the same validation, audit entries and `prompt.updated` events
 * as the admin API.
 */
import { AppError, evalCaseSchema, type EvalCase } from '@tomato/core';
import { createPgPool, createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { readdir, readFile } from 'node:fs/promises';
import { ConfigPublisher } from '../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { EvalsService } from '../apps/backend/control-plane/src/modules/evals/evals.service';
import {
  createDatasetBody,
  createDatasetVersionBody,
} from '../apps/backend/control-plane/src/modules/evals/evals.validator';
import { PromptsService } from '../apps/backend/control-plane/src/modules/prompts/prompts.service';
import {
  createPromptBody,
  createVersionBody,
} from '../apps/backend/control-plane/src/modules/prompts/prompts.validator';
import { teamsRepository } from '../apps/backend/control-plane/src/modules/teams/teams.repository';
import { TeamsService } from '../apps/backend/control-plane/src/modules/teams/teams.service';

const ACTOR = 'script:seed-evals';
const { DATABASE_URL, REDIS_URL, KEY_HASH_PEPPER } = process.env;
if (!DATABASE_URL || !REDIS_URL || !KEY_HASH_PEPPER) {
  throw new Error('DATABASE_URL, REDIS_URL and KEY_HASH_PEPPER must be set (.env)');
}
const teamName = process.argv[2] ?? 'refund-agent';

const logger = createLogger({ service: 'seed-evals', level: 'warn' });
const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'seed-evals' });
const redis = createRedis({ url: REDIS_URL, name: 'seed-evals', logger });
const publisher = new ConfigPublisher(redis, logger);
const apiKeys = new ApiKeysService(pool, KEY_HASH_PEPPER, publisher);
const teams = new TeamsService(pool, apiKeys, publisher);
const prompts = new PromptsService(pool, publisher);
const evals = new EvalsService(pool);

const notFound = (error: unknown) => error instanceof AppError && error.status === 404;
const readJson = async (path: string): Promise<unknown> => JSON.parse(await readFile(path, 'utf8'));
const jsonFiles = async (dir: string) =>
  (await readdir(dir))
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => `${dir}/${f}`);

/** Same JSON regardless of key order (jsonb does not keep it). */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x: unknown) =>
    x !== null && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.entries(x as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)),
        )
      : x,
  );

async function teamId(): Promise<string> {
  const found = (await teamsRepository.list(pool)).find((t) => t.name === teamName);
  if (found) return found.id;
  // createTeam always issues a first key; the seed needs none, so it is revoked at once.
  const { team, issued } = await teams.createTeam({ name: teamName }, ACTOR);
  await apiKeys.revoke(issued.key.id, ACTOR);
  console.log(`team ${teamName}: created (issue a key with POST /api/teams/${team.id}/keys)`);
  return team.id;
}

async function seedPrompt(team: string, path: string): Promise<void> {
  const file = (await readJson(path)) as {
    name: string;
    description?: string;
    versions: unknown[];
    labels?: Record<string, number>;
  };
  const head = createPromptBody.parse({ name: file.name, description: file.description ?? '' });
  const versions = file.versions.map((v) => createVersionBody.parse(v));

  let stored;
  try {
    stored = await prompts.get(team, head.name);
  } catch (error) {
    if (!notFound(error)) throw error;
    await prompts.create(team, head, ACTOR);
    stored = await prompts.get(team, head.name);
  }
  const have = stored.versions.length;
  for (let i = 0; i < Math.min(have, versions.length); i++) {
    const existing = (await prompts.getVersion(team, head.name, i + 1)).version;
    const v = versions[i]!;
    const same =
      existing.template === v.template &&
      canonical(existing.variables) === canonical(v.variables) &&
      canonical(existing.config) === canonical(v.config);
    if (!same) {
      console.warn(
        `prompt ${head.name} v${i + 1}: differs from ${path}; left as stored (versions are immutable)`,
      );
    }
  }
  let changed = false;
  for (let i = have; i < versions.length; i++) {
    const created = await prompts.createVersion(team, head.name, versions[i]!, ACTOR);
    console.log(`prompt ${head.name}: v${created.version} created`);
    changed = true;
  }
  const labels = Object.fromEntries(
    (await prompts.get(team, head.name)).labels.map((l) => [l.label, l.version]),
  );
  for (const [label, version] of Object.entries(file.labels ?? {})) {
    if (labels[label] !== undefined) continue;
    await prompts.moveLabel(
      team,
      head.name,
      label,
      { version, reason: 'seed: initial label' },
      ACTOR,
    );
    console.log(`prompt ${head.name}: ${label} -> v${version}`);
    changed = true;
  }
  if (!changed) console.log(`prompt ${head.name}: up to date (${have} versions)`);
}

async function seedDataset(team: string, path: string): Promise<void> {
  const file = (await readJson(path)) as {
    name: string;
    description?: string;
    message: string;
    cases: unknown[];
  };
  const head = createDatasetBody.parse({ name: file.name, description: file.description ?? '' });
  const body = createDatasetVersionBody.parse({ message: file.message, cases: file.cases });

  let stored;
  try {
    stored = await evals.getDataset(team, head.name);
  } catch (error) {
    if (!notFound(error)) throw error;
    await evals.createDataset(team, head, ACTOR);
    stored = await evals.getDataset(team, head.name);
  }
  const latest = stored.versions[0];
  if (latest) {
    const { cases } = await evals.getDatasetVersion(team, head.name, latest.version);
    const shape = (c: Pick<EvalCase, 'name' | 'input' | 'scorer' | 'expected'>) =>
      canonical({ name: c.name, input: c.input, scorer: c.scorer, expected: c.expected });
    const fileCases = body.cases.map((c) => shape(evalCaseSchema.parse(c)));
    if (canonical(cases.map(shape)) === canonical(fileCases)) {
      console.log(
        `dataset ${head.name}: v${latest.version} is up to date (${latest.caseCount} cases)`,
      );
      return;
    }
  }
  const created = await evals.createDatasetVersion(team, head.name, body, ACTOR);
  console.log(`dataset ${head.name}: v${created.version} created (${created.caseCount} cases)`);
}

try {
  const team = await teamId();
  for (const path of await jsonFiles('evaluation/prompts')) await seedPrompt(team, path);
  for (const path of await jsonFiles('evaluation/datasets')) await seedDataset(team, path);
} finally {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
