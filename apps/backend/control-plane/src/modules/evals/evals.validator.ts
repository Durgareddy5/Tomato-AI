import { MAX_CASES_PER_VERSION, evalCaseSchema } from '@tomato/core';
import { MODEL_CATALOG } from '@tomato/providers';
import { z } from 'zod';
import { promptName } from '../prompts/prompts.validator';

/** Dataset names follow the prompt-name rule (infra/migrations/011_prompts_evals.sql). */
export const datasetName = promptName;

export const createDatasetBody = z
  .object({
    name: datasetName,
    description: z.string().trim().max(500).default(''),
  })
  .strict();

/**
 * A new immutable dataset version: the JSON import (§11.2). Case names must
 * be unique so a result table reads unambiguously.
 */
export const createDatasetVersionBody = z
  .object({
    message: z.string().trim().min(1).max(500),
    cases: z
      .array(evalCaseSchema)
      .min(1)
      .max(MAX_CASES_PER_VERSION)
      .refine((cases) => new Set(cases.map((c) => c.name)).size === cases.length, {
        message: 'case names must be unique',
      }),
  })
  .strict();

const unique = <T>(items: readonly T[]) => new Set(items).size === items.length;
const CATALOG_IDS = new Set(MODEL_CATALOG.map((m) => m.id));

/**
 * POST …/evals/runs: up to 4 prompt versions × 4 models, every one an
 * explicit catalog model (an eval compares models; it never routes).
 */
export const createRunBody = z
  .object({
    prompt: promptName,
    versions: z
      .array(z.number().int().min(1))
      .min(1)
      .max(4)
      .refine(unique, { message: 'versions must be unique' }),
    models: z
      .array(
        z.string().refine((id) => CATALOG_IDS.has(id), {
          message: 'not a model in the catalog (GET /v1/models)',
        }),
      )
      .min(1)
      .max(4)
      .refine(unique, { message: 'models must be unique' }),
    dataset: datasetName,
    /** Omitted: the dataset's latest version. */
    dataset_version: z.number().int().min(1).optional(),
  })
  .strict();

export const datasetParams = z.object({ id: z.uuid(), name: datasetName });
export const datasetVersionParams = datasetParams.extend({
  version: z.coerce.number().int().min(1),
});
export const runParams = z.object({ id: z.uuid(), runId: z.uuid() });
export const resultsQuery = z.object({
  version: z.coerce.number().int().min(1).optional(),
  model: z.string().min(1).max(100).optional(),
});
