import { baseEnvSchema, isWellFormedApiKey, loadEnv } from '@tomato/core';
import { z } from 'zod';

const ms = (defaultMs: number, min: number) => z.coerce.number().int().min(min).default(defaultMs);

/**
 * The reference refund agent (§12). It owns the `refund` schema (Postgres)
 * and calls the gateway like any team: with its own key, through the
 * public API. Redis is only for its spans (best effort).
 */
export const refundAgentEnvSchema = baseEnvSchema.extend({
  REFUND_AGENT_PORT: z.coerce.number().int().min(1).max(65_535).default(8082),
  HOST: z.string().default('0.0.0.0'),
  /** The gateway's base URL (without /v1). */
  GATEWAY_URL: z.url().default('http://127.0.0.1:8080'),
  /** The refund-agent team's key (`pnpm refund:key` writes it to .env). */
  REFUND_AGENT_API_KEY: z.string().refine(isWellFormedApiKey, 'not a Tomato API key (tk_live_…)'),
  /** "auto": the team's routing policy picks the model (§6). */
  REFUND_AGENT_MODEL: z.string().min(1).max(256).default('auto'),
  /** The registry prompt and the label the agent runs (§11.1). */
  REFUND_AGENT_PROMPT: z.string().min(1).default('refund-agent'),
  REFUND_AGENT_PROMPT_LABEL: z.string().min(1).default('production'),
  /** Signs eligibility tokens (§12.3). A secret of this service only. */
  REFUND_AGENT_SECRET: z.string().min(32, 'must be at least 32 characters'),
  /** The longest one gateway call may take. */
  REFUND_AGENT_CALL_TIMEOUT_MS: ms(60_000, 1_000),
  /** The longest a whole turn may take (all its calls); the conversation is busy meanwhile. */
  REFUND_AGENT_TURN_TIMEOUT_MS: ms(180_000, 5_000),
  /** Sign-in sessions last this long. */
  REFUND_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  /** Login attempts per client IP per minute. */
  REFUND_LOGIN_PER_MINUTE: z.coerce.number().int().min(1).default(10),
  /**
   * The session cookie's Secure flag: only sent over HTTPS. Default: on in
   * production. Set it to false only for a plain-HTTP demo deployment.
   */
  REFUND_COOKIE_SECURE: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
});

export type RefundAgentEnv = z.infer<typeof refundAgentEnvSchema>;

export const loadRefundAgentEnv = (source?: Record<string, string | undefined>): RefundAgentEnv =>
  loadEnv(refundAgentEnvSchema, source);

/** Secure cookies: the explicit flag, else on in production. */
export const cookieSecure = (env: RefundAgentEnv): boolean =>
  env.REFUND_COOKIE_SECURE ?? env.NODE_ENV === 'production';
