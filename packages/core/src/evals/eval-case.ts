import { z } from 'zod';

/**
 * An evaluation case (docs/ARCHITECTURE.md §11.2): its input (the prompt's
 * variables and the conversation), what is expected, and which scorer
 * decides. Checked when a dataset version is imported, so the runner only
 * ever sees well-formed cases. Deterministic scorers only: llm_judge is
 * future work (§22).
 */
export const EVAL_SCORERS = ['exact_decision', 'json_field', 'expected_tools'] as const;
export type EvalScorer = (typeof EVAL_SCORERS)[number];

export const MAX_CASES_PER_VERSION = 500;

const message = z
  .object({
    role: z.enum(['user', 'assistant']),
    content: z.string().min(1).max(20_000),
  })
  .strict();

export const evalInputSchema = z
  .object({
    /** Values for the prompt version's variables. */
    variables: z.record(z.string(), z.unknown()).default({}),
    /** The conversation after the system prompt; it must end with the user. */
    messages: z
      .array(message)
      .min(1)
      .max(20)
      .refine((ms) => ms.at(-1)?.role === 'user', {
        message: 'the last message must be the user’s',
      }),
  })
  .strict();

/** A JSON object field path: `decision` or `refund.amount` (letters, digits, _, dots). */
const fieldPath = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)*$/);

const base = {
  name: z.string().trim().min(1).max(200),
  input: evalInputSchema,
};

export const evalCaseSchema = z.discriminatedUnion('scorer', [
  /** The answer is JSON whose `field` (default `decision`) equals `decision`. */
  z
    .object({
      ...base,
      scorer: z.literal('exact_decision'),
      expected: z
        .object({
          decision: z.string().trim().min(1).max(64),
          field: fieldPath.default('decision'),
        })
        .strict(),
    })
    .strict(),
  /** The answer is JSON and every listed field has the listed value. */
  z
    .object({
      ...base,
      scorer: z.literal('json_field'),
      expected: z
        .object({
          fields: z
            .record(fieldPath, z.unknown())
            .refine((f) => Object.keys(f).length >= 1 && Object.keys(f).length <= 20, {
              message: 'list 1 to 20 fields',
            }),
        })
        .strict(),
    })
    .strict(),
  /**
   * The answer calls exactly these tools, in this order; `arguments` checks
   * listed argument values of a tool's (first) call.
   */
  z
    .object({
      ...base,
      scorer: z.literal('expected_tools'),
      expected: z
        .object({
          tools: z
            .array(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/))
            .min(1)
            .max(10),
          arguments: z.record(z.string(), z.record(fieldPath, z.unknown())).optional(),
        })
        .strict(),
    })
    .strict(),
]);

export type EvalCase = z.infer<typeof evalCaseSchema>;
export type EvalCaseInput = z.infer<typeof evalInputSchema>;
