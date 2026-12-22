import {
  CACHE_ALL_ROUTES,
  CACHE_SCOPES,
  CACHE_THRESHOLD,
  CACHE_TTL_SECONDS,
  PII_MODES,
  PII_TTL_SECONDS,
  ROUTE_NAME_PATTERN,
} from '@tomato/core';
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

const cacheThreshold = z.number().min(CACHE_THRESHOLD.min).max(CACHE_THRESHOLD.max);
const cacheTtl = z.number().int().min(CACHE_TTL_SECONDS.min).max(CACHE_TTL_SECONDS.max);

/**
 * PATCH /api/teams/:id/cache: the team's defaults (§9.1). Only the fields
 * sent change. Same names as GET returns. Bounds are 010_semantic_cache.sql's.
 */
export const updateCacheBody = z
  .object({
    enabled: z.boolean().optional(),
    threshold: cacheThreshold.optional(),
    ttl_s: cacheTtl.optional(),
  })
  .strict()
  .refine((b) => Object.values(b).some((v) => v !== undefined), {
    message: 'nothing to update: send enabled, threshold or ttl_s',
  });

/**
 * PUT /api/teams/:id/cache/rules/:route: the whole rule of one route.
 * threshold / ttl_s absent or null = the team default.
 */
export const putCacheRuleBody = z
  .object({
    scope: z.enum(CACHE_SCOPES),
    threshold: cacheThreshold.nullable().optional(),
    ttl_s: cacheTtl.nullable().optional(),
  })
  .strict();

/** `*` (every route without its own rule) or an X-Tomato-Route value. */
export const cacheRouteParam = z.object({
  route: z.string().refine((r) => r === CACHE_ALL_ROUTES || ROUTE_NAME_PATTERN.test(r), {
    message: 'route must be "*" or 1-64 letters, digits, ".", "_" or "-".',
  }),
});
