import type { ProviderName } from './types';

/**
 * The models the gateway can route to (§6.1).
 *
 * - Limits: each provider's /models endpoint (checked 2026-12-22).
 * - Timeouts: from measured latencies.
 * - Prices: official list prices, paid/standard tier, USD per 1M tokens,
 *   checked 2026-12-22 (sources below). They seed the versioned
 *   `platform.provider_pricing` table (Phase 4), which is the runtime source
 *   for billing; the router uses these for the `cheapest` ranking.
 */
export type ModelTier = 'fast' | 'balanced' | 'quality';

/**
 * Static quality score for the `quality` strategy (§6.1). Derived from the
 * tier only: our judgement of each model's class, not a benchmark result.
 */
export const QUALITY_SCORE: Readonly<Record<ModelTier, number>> = {
  quality: 3,
  balanced: 2,
  fast: 1,
};

/**
 * One price, in force from `effectiveFrom` until the next entry's date.
 * Decimal strings, never floats: money is exact (§7.3) and these are seeded
 * as-is into numeric columns.
 */
export interface ModelPrice {
  /** First UTC day this price applies. null = already in force when we checked (start unknown). */
  effectiveFrom: string | null;
  inputPer1M: string;
  /** null = the provider lists no cached-input price. */
  cachedInputPer1M: string | null;
  /** Reasoning ("thinking") tokens are billed at this rate too. */
  outputPer1M: string;
}

export interface ModelPricing {
  currency: 'USD';
  source: string;
  checkedOn: string;
  /** Oldest first. */
  prices: readonly ModelPrice[];
}

const GROQ_PRICES = 'https://console.groq.com/docs/models';
const GEMINI_PRICES = 'https://aistudio.google.com/docs/pricing';
const CHECKED_ON = '2026-12-22';

export interface ModelSpec {
  /** Public id clients send in `model`. Same as the provider's id, for clarity. */
  id: string;
  provider: ProviderName;
  /** The id sent upstream. */
  upstreamModel: string;
  tier: ModelTier;
  /** Listed by the provider as preview: may be removed at short notice. */
  preview?: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  capabilities: {
    streaming: boolean;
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
  pricing: ModelPricing;
}

const price = (source: string, ...prices: ModelPrice[]): ModelPricing => ({
  currency: 'USD',
  source,
  checkedOn: CHECKED_ON,
  prices,
});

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
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: false,
      reasoning: true,
    },
    timeouts: { firstTokenMs: 8_000, totalMs: 60_000 },
    pricing: price(GROQ_PRICES, {
      effectiveFrom: null,
      inputPer1M: '0.17',
      cachedInputPer1M: null,
      outputPer1M: '0.36',
    }),
  },
  {
    id: 'openai/gpt-oss-120b',
    provider: 'groq',
    upstreamModel: 'openai/gpt-oss-120b',
    tier: 'quality',
    contextWindow: 131_072,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: true,
    },
    timeouts: { firstTokenMs: 10_000, totalMs: 90_000 },
    pricing: price(GROQ_PRICES, {
      effectiveFrom: null,
      inputPer1M: '0.33',
      cachedInputPer1M: null,
      outputPer1M: '0.71',
    }),
  },
  {
    id: 'qwen/qwen3.8-27b',
    provider: 'groq',
    upstreamModel: 'qwen/qwen3.8-27b',
    tier: 'balanced',
    // Groq lists it under "Preview Models": kept only as the last fallback.
    preview: true,
    contextWindow: 131_072,
    maxOutputTokens: 16_384,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: false,
      reasoning: false,
    },
    timeouts: { firstTokenMs: 8_000, totalMs: 60_000 },
    pricing: price(GROQ_PRICES, {
      effectiveFrom: null,
      inputPer1M: '0.80',
      cachedInputPer1M: null,
      outputPer1M: '4.00',
    }),
  },
  // ---- Gemini: 1M context, slower first token, occasional 503 "high demand".
  {
    id: 'gemini-3.1-flash-lite',
    provider: 'gemini',
    upstreamModel: 'gemini-3.1-flash-lite',
    tier: 'fast',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: true,
    },
    timeouts: { firstTokenMs: 10_000, totalMs: 60_000 },
    pricing: price(GEMINI_PRICES, {
      effectiveFrom: null,
      inputPer1M: '0.25',
      cachedInputPer1M: '0.025',
      outputPer1M: '1.50',
    }),
  },
  {
    id: 'gemini-3.5-flash-lite',
    provider: 'gemini',
    upstreamModel: 'gemini-3.5-flash-lite',
    tier: 'balanced',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: true,
    },
    timeouts: { firstTokenMs: 12_000, totalMs: 90_000 },
    pricing: price(GEMINI_PRICES, {
      effectiveFrom: null,
      inputPer1M: '0.30',
      cachedInputPer1M: '0.03',
      outputPer1M: '2.50',
    }),
  },
  {
    id: 'gemini-3.6-flash',
    provider: 'gemini',
    upstreamModel: 'gemini-3.6-flash',
    tier: 'quality',
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: true,
    },
    timeouts: { firstTokenMs: 20_000, totalMs: 120_000 },
    pricing: price(
      GEMINI_PRICES,
      { effectiveFrom: null, inputPer1M: '0.75', cachedInputPer1M: '0.075', outputPer1M: '3.75' },
      // The page says "starting January 1, 2027" without a timezone; we use 00:00 UTC.
      {
        effectiveFrom: '2027-01-01',
        inputPer1M: '1.50',
        cachedInputPer1M: '0.15',
        outputPer1M: '7.50',
      },
    ),
  },
  // ---- Mock: our own OpenAI-compatible server, for load tests and CI (§17).
  {
    id: 'mock-fast',
    provider: 'mock',
    upstreamModel: 'mock-fast',
    tier: 'fast',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: false,
    },
    timeouts: { firstTokenMs: 5_000, totalMs: 60_000 },
    pricing: price('not a real provider: free', {
      effectiveFrom: null,
      inputPer1M: '0',
      cachedInputPer1M: null,
      outputPer1M: '0',
    }),
  },
  {
    id: 'mock-quality',
    provider: 'mock',
    upstreamModel: 'mock-quality',
    tier: 'quality',
    contextWindow: 131_072,
    maxOutputTokens: 8_192,
    capabilities: {
      streaming: true,
      tools: true,
      jsonMode: true,
      jsonSchema: true,
      reasoning: false,
    },
    timeouts: { firstTokenMs: 5_000, totalMs: 60_000 },
    pricing: price('not a real provider: free', {
      effectiveFrom: null,
      inputPer1M: '0',
      cachedInputPer1M: null,
      outputPer1M: '0',
    }),
  },
];

/**
 * The price in force at `at` (UTC). Entries are sorted oldest first; the
 * last one whose effectiveFrom is not after `at` wins.
 */
export function priceAt(pricing: ModelPricing, at: Date): ModelPrice {
  const day = at.toISOString().slice(0, 10);
  let current: ModelPrice | undefined;
  for (const entry of pricing.prices) {
    if (entry.effectiveFrom === null || entry.effectiveFrom <= day) current = entry;
  }
  if (!current) throw new Error('no price in force: catalog pricing is misconfigured');
  return current;
}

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
