import { baseEnvSchema, envFlag, loadEnv } from '@tomato/core';
import { z } from 'zod';

const optional = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

export const controlPlaneEnvSchema = baseEnvSchema.extend({
  CONTROL_PLANE_PORT: z.coerce.number().int().min(1).max(65_535).default(8081),
  HOST: z.string().default('0.0.0.0'),
  KEY_HASH_PEPPER: z.string().min(32, 'must be at least 32 characters'),
  ADMIN_TOKEN: z.string().min(32, 'must be at least 32 characters'),
  /** Evaluator test hooks (§16). Off unless explicitly enabled. */
  ENABLE_EVAL_HOOKS: envFlag(false),
  /** Per client IP, per minute: the hooks are unauthenticated by contract. */
  EVAL_HOOKS_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /** Only presence matters here: it decides which providers are listed. */
  GEMINI_API_KEY: optional,
  GROQ_API_KEY: optional,
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
  /** Admin console sign-in sessions last this long (§20). */
  ADMIN_SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(12),
  /** Sign-in attempts per client IP and per email, per minute. */
  ADMIN_LOGIN_PER_MINUTE: z.coerce.number().int().min(1).default(10),
  /**
   * The session cookie's Secure flag (HTTPS only). Default: on in production.
   * Set it to false only for a plain-HTTP demo deployment.
   */
  ADMIN_COOKIE_SECURE: z
    .enum(['true', 'false', '1', '0'])
    .optional()
    .transform((v) => (v === undefined ? undefined : v === 'true' || v === '1')),
});

export type ControlPlaneEnv = z.infer<typeof controlPlaneEnvSchema>;

/** Secure cookies: the explicit flag, else on in production. */
export const adminCookieSecure = (env: ControlPlaneEnv): boolean =>
  env.ADMIN_COOKIE_SECURE ?? env.NODE_ENV === 'production';

export const loadControlPlaneEnv = (source?: Record<string, string | undefined>) =>
  loadEnv(controlPlaneEnvSchema, source);
