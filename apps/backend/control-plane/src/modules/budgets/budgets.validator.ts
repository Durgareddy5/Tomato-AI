import { z } from 'zod';

export const periodParam = z.object({ period: z.enum(['daily', 'monthly']) });

/**
 * One period's budget. Money is a decimal string (numeric(14,4): up to
 * 10 integer digits, 4 decimals), never a JSON float; a number is accepted
 * only as an integer. null = no limit of that kind; at least one limit is
 * required (to have none, delete the budget).
 */
const inr = z.union([
  z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, 'a decimal amount in ₹, at most 4 decimals'),
  z
    .number()
    .int()
    .min(0)
    .max(9_999_999_999)
    .transform((n) => String(n)),
]);

const tokens = z.union([
  z.string().regex(/^\d{1,15}$/, 'a whole number of tokens'),
  z
    .number()
    .int()
    .min(0)
    .max(999_999_999_999_999)
    .transform((n) => String(n)),
]);

export const putBudgetBody = z
  .object({
    limit_inr: inr.nullable(),
    limit_tokens: tokens.nullable(),
    warn_pct: z.number().int().min(1).max(100).default(80),
  })
  .strict()
  .refine((b) => b.limit_inr !== null || b.limit_tokens !== null, {
    message: 'set limit_inr, limit_tokens or both (to remove every limit, delete the budget)',
    path: ['limit_inr'],
  });
