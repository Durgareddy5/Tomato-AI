import { baseEnvSchema, isWellFormedApiKey, loadEnv } from '@tomato/core';
import { z } from 'zod';

const ms = (defaultMs: number, min: number) => z.coerce.number().int().min(min).default(defaultMs);

/**
 * The eval runner (§11.2) talks to Postgres and to the gateway's public
 * API, nothing else: no Redis, no provider keys. Every call goes through
 * the gateway, so evals are rate-limited, budgeted, traced and charged like
 * any team's traffic.
 */
export const evalRunnerEnvSchema = baseEnvSchema.omit({ REDIS_URL: true }).extend({
  /** The gateway's base URL (without /v1). */
  GATEWAY_URL: z.url().default('http://127.0.0.1:8080'),
  /** The platform-evals team's key (`pnpm eval:team` writes it to .env). */
  EVAL_RUNNER_API_KEY: z.string().refine(isWellFormedApiKey, 'not a Tomato API key (tk_live_…)'),
  /** Gateway calls in flight at once, per runner. Low: free-tier providers allow few RPM. */
  EVAL_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(3),
  /** How often an idle runner looks for a queued run. */
  EVAL_POLL_MS: ms(2_000, 100),
  /** The longest one gateway call may take (reasoning models are slow). */
  EVAL_CALL_TIMEOUT_MS: ms(120_000, 1_000),
  /** A running run whose heartbeat is older than this is taken over (its runner died). */
  EVAL_STALE_MS: ms(120_000, 10_000),
  /** Retries of one call after a 429 rate limit (each waits the Retry-After). */
  EVAL_MAX_RETRIES: z.coerce.number().int().min(0).max(10).default(4),
});

export type EvalRunnerEnv = z.infer<typeof evalRunnerEnvSchema>;

export const loadEvalRunnerEnv = (source?: Record<string, string | undefined>): EvalRunnerEnv =>
  loadEnv(evalRunnerEnvSchema, source);
