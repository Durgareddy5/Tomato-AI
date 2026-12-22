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
});

export type ControlPlaneEnv = z.infer<typeof controlPlaneEnvSchema>;

export const loadControlPlaneEnv = (source?: Record<string, string | undefined>) =>
  loadEnv(controlPlaneEnvSchema, source);
