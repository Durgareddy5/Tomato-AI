import { PII_MODES, PII_TTL_SECONDS } from '@tomato/core';
import { z } from 'zod';

/**
 * A team's blocked topics (§8.3): at most 100, each 1-200 characters,
 * trimmed, duplicates dropped. Shared by the eval hook and the admin API.
 */
export const blockedTopicsSchema = z
  .array(z.string().trim().min(1).max(200))
  .max(100)
  .transform((topics) => [...new Set(topics)]);

/**
 * PATCH /api/teams/:id/guardrails. Only the fields sent change;
 * `blocked_topics` replaces the whole list. The bounds are the database's
 * (008_guardrails.sql), so a value accepted here always stores.
 */
export const updateGuardrailsBody = z
  .object({
    pii_mode: z.enum(PII_MODES).optional(),
    pii_ttl_s: z.number().int().min(PII_TTL_SECONDS.min).max(PII_TTL_SECONDS.max).optional(),
    store_prompts: z.boolean().optional(),
    blocked_topics: blockedTopicsSchema.optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'nothing to update: send pii_mode, pii_ttl_s, store_prompts or blocked_topics',
  });

export type UpdateGuardrailsBody = z.infer<typeof updateGuardrailsBody>;
