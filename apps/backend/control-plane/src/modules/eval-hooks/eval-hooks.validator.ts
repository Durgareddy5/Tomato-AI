import { z } from 'zod';

/** null means "not set", the same as leaving the field out. */
const opt = <T extends z.ZodType>(schema: T) =>
  schema.nullish().transform((v) => (v === null ? undefined : v));

/**
 * POST /api/eval/team body (§16). Every field optional; unknown fields are
 * ignored so the evaluators' payload can grow without breaking us.
 */
export const evalTeamBody = z
  .object({
    rpm: opt(z.number().int().min(1).max(100_000)),
    budget_inr: opt(z.number().finite().min(0).max(1_000_000_000)),
    blocked_topics: opt(
      z
        .array(z.string().trim().min(1).max(200))
        .max(100)
        .transform((topics) => [...new Set(topics)]),
    ),
  })
  .loose();

export type EvalTeamBody = z.infer<typeof evalTeamBody>;
