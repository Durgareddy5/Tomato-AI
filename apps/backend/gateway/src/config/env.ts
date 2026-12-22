import { baseEnvSchema, envFlag, loadEnv } from '@tomato/core';
import { z } from 'zod';

const optionalSecret = z
  .string()
  .optional()
  .transform((v) => (v && v.trim().length > 0 ? v.trim() : undefined));

export const gatewayEnvSchema = baseEnvSchema
  .extend({
    PORT: z.coerce.number().int().min(1).max(65_535).default(8080),
    HOST: z.string().default('0.0.0.0'),
    GEMINI_API_KEY: optionalSecret,
    GROQ_API_KEY: optionalSecret,
    KEY_HASH_PEPPER: z.string().min(32, 'must be at least 32 characters'),
    ENABLE_MOCK_PROVIDER: envFlag(false),
    MOCK_LLM_URL: z.url().default('http://127.0.0.1:8090/v1'),
    /** Honour X-Tomato-Chaos (§6.7). Off unless set; the evaluation deployment sets it. */
    ENABLE_CHAOS_HEADER: envFlag(false),
    /**
     * Wait assumed when a provider's 429 carries no Retry-After: the 429
     * cooldown for that model, and the Retry-After we send when every
     * provider is rate limiting and none said how long (§6.3).
     */
    PROVIDER_RETRY_AFTER_DEFAULT_SECONDS: z.coerce.number().int().min(1).max(60).default(5),
    /** Number of proxy hops in front of the gateway (Caddy = 1). */
    TRUST_PROXY_HOPS: z.coerce.number().int().min(0).default(0),
    SHUTDOWN_GRACE_MS: z.coerce.number().int().min(0).default(25_000),
  })
  .refine((env) => env.GEMINI_API_KEY || env.GROQ_API_KEY || env.ENABLE_MOCK_PROVIDER, {
    message:
      'configure at least one provider (GEMINI_API_KEY, GROQ_API_KEY or ENABLE_MOCK_PROVIDER)',
  });

export type GatewayEnv = z.infer<typeof gatewayEnvSchema>;

export const loadGatewayEnv = (source?: Record<string, string | undefined>): GatewayEnv =>
  loadEnv(gatewayEnvSchema, source);
