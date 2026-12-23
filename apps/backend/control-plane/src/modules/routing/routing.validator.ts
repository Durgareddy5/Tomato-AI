import { ROUTE_NAME_PATTERN } from '@tomato/core';
import { z } from 'zod';

/** An X-Tomato-Route value (the team's default has no route segment). */
export const routingRouteParam = z.object({ route: z.string().regex(ROUTE_NAME_PATTERN) });

/**
 * PUT /api/teams/:id/routing[/:route]: the whole policy. Entries in order:
 * primaries are ranked by the strategy, fallbacks are tried in this order
 * after them (§6.1). `shadow`: a candidate model that gets a copy of
 * `sample_pct`% of the policy's requests after the response (§11.3); null = none.
 */
export const putRoutingBody = z
  .object({
    strategy: z.enum(['cheapest', 'fastest', 'quality']),
    timeout_ms: z.number().int().min(1_000).max(300_000).default(60_000),
    entries: z
      .array(
        z
          .object({
            provider: z.string().min(1).max(32),
            model: z.string().min(1).max(200),
            role: z.enum(['primary', 'fallback']),
            weight: z.number().int().min(0).max(100).default(100),
          })
          .strict(),
      )
      .min(1)
      .max(10),
    shadow: z
      .object({
        provider: z.string().min(1).max(32),
        model: z.string().min(1).max(200),
        sample_pct: z.number().int().min(1).max(100),
      })
      .strict()
      .nullable()
      .default(null),
  })
  .strict()
  .refine((b) => b.entries.some((e) => e.role === 'primary'), {
    message: 'at least one primary model is required',
    path: ['entries'],
  })
  .refine((b) => new Set(b.entries.map((e) => e.model)).size === b.entries.length, {
    message: 'each model may appear once',
    path: ['entries'],
  })
  .refine((b) => !b.shadow || !b.entries.some((e) => e.model === b.shadow!.model), {
    message: 'the shadow model must not already serve this policy',
    path: ['shadow', 'model'],
  });
