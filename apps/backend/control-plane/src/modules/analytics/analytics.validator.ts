import { TRACE_STATUSES } from '@tomato/core';
import { z } from 'zod';
import { WINDOW_NAMES } from './analytics.model';

/**
 * Query strings of the analytics API. Every value is checked before it
 * reaches SQL; a repeated parameter (?a=1&a=2) arrives as an array and is
 * refused like any other wrong type.
 */

const name = z.string().trim().min(1).max(200);
const window = z.enum(WINDOW_NAMES).default('1h');

/** Filters every rollup query accepts. */
const rollupFilters = {
  window,
  team_id: z.uuid().optional(),
  provider: name.optional(),
  model: name.optional(),
  route: name.optional(),
};

export const metricsQuery = z.object({
  ...rollupFilters,
  group_by: z.enum(['team', 'provider', 'model', 'route']).optional(),
});

export const timeseriesQuery = z.object(rollupFilters);

export const spendQuery = z.object({
  window,
  team_id: z.uuid().optional(),
  group_by: z.enum(['team', 'provider', 'model', 'kind']).default('team'),
});

export const providersQuery = z.object({
  window,
  team_id: z.uuid().optional(),
});

export const tracesQuery = z
  .object({
    /** A range (from/to, ISO 8601) or a window; without either, the last 24 h. */
    from: z.iso.datetime({ offset: true }).optional(),
    to: z.iso.datetime({ offset: true }).optional(),
    window: z.enum(WINDOW_NAMES).optional(),
    team_id: z.uuid().optional(),
    status: z.enum(TRACE_STATUSES).optional(),
    provider: name.optional(),
    model: name.optional(),
    route: name.optional(),
    session_id: z.string().min(1).max(128).optional(),
    trace_id: z
      .string()
      .regex(/^[0-9a-f]{32}$/, '32 lowercase hex characters')
      .optional(),
    min_latency_ms: z.coerce.number().nonnegative().max(86_400_000).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(512).optional(),
  })
  // The range itself (order, at most 31 days) is checked once it is resolved,
  // in the controller: it may have only one side given.
  .refine((q) => !(q.window && (q.from || q.to)), {
    message: 'give either window or from/to, not both',
    path: ['window'],
  });

/** Our request ids (req_…) and anything a test or a future id format may use: no SQL meaning. */
export const requestIdParam = z.object({ requestId: z.string().regex(/^[\w.:-]{1,128}$/) });

/** GET /api/sessions: agent conversations (requests grouped by session id). */
export const sessionsQuery = z
  .object({
    window: z.enum(WINDOW_NAMES).default('24h'),
    team_id: z.uuid().optional(),
    route: name.optional(),
    limit: z.coerce.number().int().min(1).max(100).default(25),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

/** GET /api/sessions/:sessionId?team_id=: a session id is unique only within its team. */
export const sessionQuery = z.object({ team_id: z.uuid() }).strict();
export const sessionIdParam = z.object({ sessionId: z.string().min(1).max(128) });
