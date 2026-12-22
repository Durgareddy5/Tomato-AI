import {
  MAX_TEMPLATE_CHARS,
  PROMPT_LABEL_PATTERN,
  PROMPT_NAME_PATTERN,
  promptConfigSchema,
  promptVariablesSchema,
} from '@tomato/core';
import { z } from 'zod';

/** The bounds match infra/migrations/011_prompts_evals.sql. */
export const promptName = z.string().regex(PROMPT_NAME_PATTERN, {
  message: 'a name is 1-64 lower-case letters, digits, ".", "_" or "-"',
});

export const createPromptBody = z
  .object({
    name: promptName,
    description: z.string().trim().max(500).default(''),
  })
  .strict();

/** A new immutable version (§11.1). The template is checked against the variables by the service. */
export const createVersionBody = z
  .object({
    template: z.string().min(1).max(MAX_TEMPLATE_CHARS),
    variables: promptVariablesSchema.default([]),
    config: promptConfigSchema.default({}),
    message: z.string().trim().min(1).max(500),
  })
  .strict();

/** PUT …/labels/:label: promotion = moving the label (rollback too). */
export const moveLabelBody = z
  .object({
    version: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500),
    /** The eval run this decision was based on (it must include the version). */
    eval_run_id: z.uuid().optional(),
  })
  .strict();

export const promptParams = z.object({ id: z.uuid(), name: promptName });
export const versionParams = promptParams.extend({ version: z.coerce.number().int().min(1) });
export const labelParams = promptParams.extend({
  label: z.string().regex(PROMPT_LABEL_PATTERN),
});
