import type { ProviderName } from './types';

/**
 * The models the gateway can route to (§6.1).
 *
 * Limits come from each provider's /models endpoint (checked 2026-12-22);
 * timeouts from measured latencies. Prices are added with budgets (Phase 4)
 * as versioned rows in `platform.provider_pricing`, not here, so a price
 * change never needs a deploy.
 */
export type ModelTier = 'fast' | 'balanced' | 'quality';

export interface ModelSpec {
  /** Public id clients send in `model`. Same as the provider's id, for clarity. */
  id: string;
  provider: ProviderName;
  /** The id sent upstream. */
  upstreamModel: string;
  tier: ModelTier;
  contextWindow: number;
  maxOutputTokens: number;
  capabilities: {
    tools: boolean;
    /** response_format: json_object */
    jsonMode: boolean;
    /** response_format: json_schema, verified to work reliably. */
    jsonSchema: boolean;
    /** Spends hidden reasoning tokens (slower first token, billed as output). */
    reasoning: boolean;
  };
  timeouts: {
    /** Max wait for the first upstream event; fail over if exceeded. */
    firstTokenMs: number;
    /** Hard cap for the whole upstream call. */
    totalMs: number;
  };
}

export const MODEL_CATALOG: readonly ModelSpec[] = [
  // ---- Groq: LPU inference, very low latency, tight free-tier RPM.
  {
    id: 'openai/gpt-oss-20b',
    provider: 'groq',
    upstreamModel: 'openai/gpt-oss-20b',
    tier: 'fast',
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    // json_schema: the model sometimes answers with a tool call instead (Groq
    // returns 400 tool_use_failed), so we do not advertise it.
    capabilities: { tools: true, jsonMode: true, jsonSchema: false, reasoning: true },
    timeouts: { firstTokenMs: 8_000, totalMs: 60_000 },
  },
  {
    id: 'openai/gpt-oss-120b',
    provider: 'groq',
    upstreamModel: 'openai/gpt-oss-120b',
    tier: 'quality',
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: true },
    timeouts: { firstTokenMs: 10_000, totalMs: 90_000 },
  },
  {
    id: 'qwen/qwen3.8-27b',
    provider: 'groq',
    upstreamModel: 'qwen/qwen3.8-27b',
    tier: 'balanced',
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    capabilities: { tools: true, jsonMode: true, jsonSchema: false, reasoning: false },
    timeouts: { firstTokenMs: 8_000, totalMs: 60_000 },
  },
  // ---- Gemini: 1M context, slower first token, occasional 503 "high demand".
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    upstreamModel: 'gemini-3.1-flash-lite',
    tier: 'fast',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: true },
    timeouts: { firstTokenMs: 10_000, totalMs: 60_000 },
  },
  {
    id: 'gemini-3.5-flash-lite',
    provider: 'gemini',
    upstreamModel: 'gemini-3.5-flash-lite',
    tier: 'balanced',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: true },
    timeouts: { firstTokenMs: 12_000, totalMs: 90_000 },
  },
  {
    id: 'gemini-3.6-flash',
    provider: 'gemini',
    upstreamModel: 'gemini-3.6-flash',
    tier: 'quality',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: true },
    timeouts: { firstTokenMs: 20_000, totalMs: 120_000 },
  },
  // ---- Mock: our own OpenAI-compatible server, for load tests and CI (§17).
  {
    id: 'mock-fast',
    provider: 'mock',
    upstreamModel: 'mock-fast',
    tier: 'fast',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: false },
    timeouts: { firstTokenMs: 5_000, totalMs: 60_000 },
  },
  {
    id: 'mock-quality',
    provider: 'mock',
    upstreamModel: 'mock-quality',
    tier: 'quality',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: false },
    timeouts: { firstTokenMs: 5_000, totalMs: 60_000 },
  },
];

export class ModelCatalog {
  private readonly byId: ReadonlyMap<string, ModelSpec>;

  constructor(
    readonly models: readonly ModelSpec[],
    enabledProviders: ReadonlySet<ProviderName>,
  ) {
    this.byId = new Map(
      models.filter((m) => enabledProviders.has(m.provider)).map((m) => [m.id, m]),
    );
  }

  get(id: string): ModelSpec | undefined {
    return this.byId.get(id);
  }

  list(): ModelSpec[] {
    return [...this.byId.values()];
  }
}
