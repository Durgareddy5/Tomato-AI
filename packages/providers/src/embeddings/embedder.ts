import { Agent, request } from 'undici';
import type { ModelPricing } from '../catalog';
import { classifyHttpError, classifyThrown, parseRetryAfter, ProviderError } from '../errors';
import type { ProviderName } from '../types';

/**
 * Text embeddings for the semantic cache and the blocked-topic check (§8.3,
 * §9). Gemini's native API (the OpenAI-compatible endpoint documents no
 * embeddings), checked 2026-12-22 against aistudio.google.com/docs/embeddings:
 *
 * - model `gemini-embedding-2`; `outputDimensionality: 768` (recommended
 *   sizes: 768, 1536, 3072). It renormalizes reduced sizes itself; we
 *   normalize again anyway, so cosine = dot product whatever it returns.
 * - It has no `taskType` field: the task goes in the text, and the docs
 *   strongly recommend it. One task for everything we embed (queries,
 *   cached questions, topics), as they also ask: sentence similarity.
 * - `batchEmbedContents` returns one vector per request, in order, and a
 *   total `usageMetadata.promptTokenCount` (measured). At most 100 requests
 *   per batch (the API says so on 101), so bigger lists are split.
 * - An empty text is refused (400), so callers never send one.
 * - Free tier: 100 embedded texts per minute per project (each text of a
 *   batch counts). A 429 carries a RetryInfo delay; see EmbeddingService.
 */
export interface EmbeddingModelSpec {
  id: string;
  provider: ProviderName;
  upstreamModel: string;
  dimensions: number;
  /** Input tokens only (outputPer1M is 0): seeded into provider_pricing like chat models. */
  pricing: ModelPricing;
}

export const EMBEDDING_DIMENSIONS = 768;

/** The task instruction, from the documented table ("Semantic similarity"). */
export const SIMILARITY_TASK_PREFIX = 'task: sentence similarity | query: ';

export const GEMINI_EMBEDDING_MODEL: EmbeddingModelSpec = {
  id: 'gemini-embedding-2',
  provider: 'gemini',
  upstreamModel: 'gemini-embedding-2',
  dimensions: EMBEDDING_DIMENSIONS,
  pricing: {
    currency: 'USD',
    // Paid tier, standard (not batch): "Text input price $0.20" per 1M tokens;
    // free tier "Free of charge". We charge list prices (§22).
    source: 'https://aistudio.google.com/docs/pricing',
    checkedOn: '2026-12-22',
    prices: [{ effectiveFrom: null, inputPer1M: '0.20', cachedInputPer1M: null, outputPer1M: '0' }],
  },
};

/** The most texts in one batchEmbedContents call. */
export const MAX_EMBED_BATCH = 100;

export interface EmbeddingResult {
  /** One unit vector per input text, in order. */
  vectors: Float32Array[];
  /** Input tokens the provider reported for the whole call; undefined if it reported none. */
  promptTokens: number | undefined;
}

export interface Embedder {
  readonly model: EmbeddingModelSpec;
  /** `texts` must be non-empty strings; the task prefix is added here. */
  embed(texts: readonly string[], signal: AbortSignal): Promise<EmbeddingResult>;
}

export const GEMINI_NATIVE_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta';
const MAX_ERROR_BODY = 4_096;

export class GeminiEmbedder implements Embedder {
  readonly model: EmbeddingModelSpec;
  private readonly url: string;
  /** Keep-alive: a new TLS connection per call would add ~100 ms. */
  private readonly agent = new Agent({
    connections: 16,
    keepAliveTimeout: 30_000,
    keepAliveMaxTimeout: 300_000,
    connect: { timeout: 5_000 },
  });

  constructor(
    private readonly options: {
      apiKey: string;
      model?: EmbeddingModelSpec;
      baseUrl?: string;
    },
  ) {
    this.model = options.model ?? GEMINI_EMBEDDING_MODEL;
    const base = (options.baseUrl ?? GEMINI_NATIVE_BASE_URL).replace(/\/+$/, '');
    this.url = `${base}/models/${this.model.upstreamModel}:batchEmbedContents`;
  }

  async embed(texts: readonly string[], signal: AbortSignal): Promise<EmbeddingResult> {
    const vectors: Float32Array[] = [];
    let tokens: number | undefined = 0;
    for (let i = 0; i < texts.length; i += MAX_EMBED_BATCH) {
      const part = await this.batch(texts.slice(i, i + MAX_EMBED_BATCH), signal);
      vectors.push(...part.vectors);
      tokens =
        tokens === undefined || part.promptTokens === undefined
          ? undefined
          : tokens + part.promptTokens;
    }
    return { vectors, promptTokens: tokens };
  }

  private async batch(texts: readonly string[], signal: AbortSignal): Promise<EmbeddingResult> {
    const model = `models/${this.model.upstreamModel}`;
    const body = {
      requests: texts.map((text) => {
        if (text.length === 0) throw new Error('cannot embed an empty text');
        return {
          model,
          content: { parts: [{ text: SIMILARITY_TASK_PREFIX + text }] },
          outputDimensionality: this.model.dimensions,
        };
      }),
    };
    let json: unknown;
    try {
      const res = await request(this.url, {
        method: 'POST',
        dispatcher: this.agent,
        signal,
        headers: {
          'x-goog-api-key': this.options.apiKey,
          'content-type': 'application/json',
          'user-agent': 'tomato-gateway/1.0',
        },
        body: JSON.stringify(body),
      });
      if (res.statusCode !== 200) {
        const text = (await res.body.text()).slice(0, MAX_ERROR_BODY);
        const error = classifyHttpError(this.model.provider, res.statusCode, text);
        if (error.kind === 'rate_limit') throw withRetryDelay(error, text);
        throw error;
      }
      json = await res.body.json();
    } catch (error) {
      throw classifyThrown(this.model.provider, error);
    }
    return parseBatch(json, texts.length, this.model.dimensions);
  }

  async close(): Promise<void> {
    await this.agent.close();
  }
}

/** Gemini puts the wait in the body (google.rpc.RetryInfo, e.g. "25s"), not in Retry-After. */
function withRetryDelay(error: ProviderError, body: string): ProviderError {
  const match = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/.exec(body);
  const retryAfterMs = match ? parseRetryAfter(match[1]) : undefined;
  if (retryAfterMs === undefined) return error;
  return new ProviderError(error.message, {
    provider: error.provider,
    kind: error.kind,
    ...(error.status !== undefined && { status: error.status }),
    retryAfterMs,
    ...(error.upstreamBody !== undefined && { upstreamBody: error.upstreamBody }),
  });
}

/** Checks the shape, the count and the size, and returns unit vectors. */
export function parseBatch(json: unknown, count: number, dimensions: number): EmbeddingResult {
  const data = json as {
    embeddings?: Array<{ values?: unknown }>;
    usageMetadata?: { promptTokenCount?: unknown };
  } | null;
  const items = data?.embeddings;
  if (!Array.isArray(items) || items.length !== count) {
    throw new ProviderError('gemini returned an unexpected embedding count', {
      provider: 'gemini',
      kind: 'model_output',
    });
  }
  const vectors = items.map((item) => {
    const values = item?.values;
    if (!Array.isArray(values) || values.length !== dimensions) {
      throw new ProviderError('gemini returned an embedding of the wrong size', {
        provider: 'gemini',
        kind: 'model_output',
      });
    }
    return normalize(Float32Array.from(values as number[]));
  });
  const tokens = data?.usageMetadata?.promptTokenCount;
  return {
    vectors,
    promptTokens:
      Number.isSafeInteger(tokens) && (tokens as number) >= 0 ? (tokens as number) : undefined,
  };
}

/** Scales to length 1, so cosine similarity is a dot product. Rejects NaN, Infinity and zero. */
export function normalize(v: Float32Array): Float32Array {
  let sum = 0;
  for (const x of v) sum += x * x;
  const norm = Math.sqrt(sum);
  if (!Number.isFinite(norm) || norm === 0) {
    throw new ProviderError('gemini returned an unusable embedding', {
      provider: 'gemini',
      kind: 'model_output',
    });
  }
  const out = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / norm;
  return out;
}

/** Cosine similarity of two unit vectors. */
export function cosine(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) throw new Error('vectors of different sizes');
  let dot = 0;
  for (let i = 0; i < a.length; i++) dot += a[i]! * b[i]!;
  return dot;
}
