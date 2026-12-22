import { createHash } from 'node:crypto';
import { costOf, toMicroInr } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import {
  ProviderError,
  SIMILARITY_TASK_PREFIX,
  type Embedder,
  type EmbeddingModelSpec,
} from '@tomato/providers';
import type { Redis } from '@tomato/db';
import type { BillingSession } from '../billing/billing-session';
import type { PricingStore } from '../billing/pricing-store';

/**
 * Embeddings for one gateway process (§8.3, §9.2): the request's question
 * (shared by the topic check and the cache: at most one call per request)
 * and the team's blocked topics (computed once, then kept).
 *
 * Never on the critical path for correctness: every failure means "no
 * embedding", and the callers fall back (phrase-only topic check, exact-only
 * cache). It is never allowed to fail a request.
 *
 * - Time limit per call (EMBEDDING_TIMEOUT_MS): a slow call is abandoned.
 * - Backoff: a 429 pauses calls for the provider's RetryInfo delay (30 s if
 *   it gives none); 3 failures in a row pause them for 30 s. While paused,
 *   requests do not wait for a call that would fail anyway.
 * - Budget: a team whose remaining budget cannot cover the call's upper
 *   bound gets no embedding (an embedding is charged, §7.3).
 * - Topic vectors: in memory, and in Redis for 30 days, keyed by a hash of
 *   the model, size, task and text, so every gateway computes a topic once.
 */

export type EmbedFailure = 'embed_unavailable' | 'budget';

export type EmbedOutcome =
  | { ok: true; query: Float32Array; topics: readonly Float32Array[] }
  | { ok: false; reason: EmbedFailure };

export interface EmbeddingServiceOptions {
  /** undefined = embeddings switched off (no Gemini key): every call reports unavailable. */
  embedder: Embedder | undefined;
  redis: Redis | undefined;
  pricing: PricingStore;
  timeoutMs: number;
  logger: Logger;
  now?: () => number;
}

const COOLDOWN_MS = 30_000;
const FAILURES_BEFORE_COOLDOWN = 3;
const TOPIC_TTL_SECONDS = 30 * 86_400;
const MAX_TOPICS_IN_MEMORY = 10_000;
/** Longest text sent for embedding (the rest is not part of the vector). */
export const MAX_EMBED_CHARS = 8_000;

export class EmbeddingService {
  private readonly now: () => number;
  private pausedUntil = 0;
  private failures = 0;
  /** Insertion order = age: the oldest topic vector is evicted first. */
  private readonly topicVectors = new Map<string, Float32Array>();

  constructor(private readonly o: EmbeddingServiceOptions) {
    this.now = o.now ?? Date.now;
  }

  get model(): EmbeddingModelSpec | undefined {
    return this.o.embedder?.model;
  }

  /** Whether a call would be attempted right now. */
  get available(): boolean {
    return this.o.embedder !== undefined && this.now() >= this.pausedUntil;
  }

  /** One per request: the question is embedded at most once, whoever asks first. */
  forRequest(
    billing: BillingSession | undefined,
    signal: AbortSignal,
    timings: Record<string, number>,
  ): RequestEmbedding {
    return new RequestEmbedding(this, billing, signal, timings);
  }

  /** @internal Used by RequestEmbedding. */
  async run(
    query: string,
    topics: readonly string[],
    billing: BillingSession | undefined,
    signal: AbortSignal,
    timings: Record<string, number>,
  ): Promise<EmbedOutcome> {
    const embedder = this.o.embedder;
    if (!embedder || !this.available) return { ok: false, reason: 'embed_unavailable' };
    // The API refuses empty texts; that is our input, not a provider failure.
    if (query.trim() === '' || topics.some((t) => t.trim() === '')) {
      return { ok: false, reason: 'embed_unavailable' };
    }

    const known = await this.knownTopics(embedder.model, topics);
    const missing = topics.filter((t) => !known.has(t));
    const texts = [clip(query), ...missing.map(clip)];

    const version = this.o.pricing.priceAt(embedder.model, this.now());
    const bound = texts.reduce(
      (n, t) => n + Buffer.byteLength(SIMILARITY_TASK_PREFIX + t, 'utf8'),
      0,
    );
    if (billing && !fits(billing, version.price, bound)) return { ok: false, reason: 'budget' };

    const started = performance.now();
    let vectors: Float32Array[];
    try {
      const result = await embedder.embed(
        texts,
        AbortSignal.any([signal, AbortSignal.timeout(this.o.timeoutMs)]),
      );
      vectors = result.vectors;
      // Tokens are at most the UTF-8 bytes sent: the bound, if none were reported.
      billing?.embeddingUsed(
        embedder.model,
        version,
        result.promptTokens ?? bound,
        result.promptTokens === undefined,
      );
      this.failures = 0;
    } catch (error) {
      this.failed(error, signal);
      return { ok: false, reason: 'embed_unavailable' };
    } finally {
      timings.embed = (timings.embed ?? 0) + (performance.now() - started);
    }

    const query_ = vectors[0]!;
    missing.forEach((topic, i) => known.set(topic, vectors[i + 1]!));
    this.remember(embedder.model, missing, known);
    return { ok: true, query: query_, topics: topics.map((t) => known.get(t)!) };
  }

  private failed(error: unknown, signal: AbortSignal): void {
    if (signal.aborted) return; // the client left: says nothing about the provider
    if (error instanceof ProviderError && error.kind === 'rate_limit') {
      this.pausedUntil = this.now() + (error.retryAfterMs ?? COOLDOWN_MS);
      this.failures = 0;
    } else if (++this.failures >= FAILURES_BEFORE_COOLDOWN) {
      this.pausedUntil = this.now() + COOLDOWN_MS;
      this.failures = 0;
    }
    this.o.logger.warn(
      {
        err: error,
        pausedForMs: Math.max(0, this.pausedUntil - this.now()),
        ...(error instanceof ProviderError && { upstreamBody: error.upstreamBody }),
      },
      'embedding call failed: falling back (phrase-only topics, exact-only cache)',
    );
  }

  /** Memory first, then one Redis MGET for the rest. Redis errors only mean "not known". */
  private async knownTopics(
    model: EmbeddingModelSpec,
    topics: readonly string[],
  ): Promise<Map<string, Float32Array>> {
    const known = new Map<string, Float32Array>();
    const ask: string[] = [];
    for (const t of topics) {
      const v = this.topicVectors.get(topicKey(model, t));
      if (v) known.set(t, v);
      else ask.push(t);
    }
    if (ask.length === 0 || !this.o.redis) return known;
    try {
      const values = await this.o.redis.mgetBuffer(...ask.map((t) => topicKey(model, t)));
      values.forEach((buf, i) => {
        const v = buf ? fromBytes(buf, model.dimensions) : undefined;
        if (v) {
          known.set(ask[i]!, v);
          this.keep(topicKey(model, ask[i]!), v);
        }
      });
    } catch {
      // Redis down: these topics are embedded again (and kept in memory).
    }
    return known;
  }

  private remember(
    model: EmbeddingModelSpec,
    topics: readonly string[],
    known: Map<string, Float32Array>,
  ): void {
    if (topics.length === 0) return;
    for (const t of topics) this.keep(topicKey(model, t), known.get(t)!);
    const redis = this.o.redis;
    if (!redis) return;
    const multi = redis.multi();
    for (const t of topics) {
      const v = known.get(t)!;
      multi.set(
        topicKey(model, t),
        Buffer.from(v.buffer, v.byteOffset, v.byteLength),
        'EX',
        TOPIC_TTL_SECONDS,
      );
    }
    multi.exec().catch(() => undefined); // best effort: memory still has them
  }

  private keep(key: string, v: Float32Array): void {
    this.topicVectors.delete(key);
    this.topicVectors.set(key, v);
    if (this.topicVectors.size > MAX_TOPICS_IN_MEMORY) {
      this.topicVectors.delete(this.topicVectors.keys().next().value!);
    }
  }
}

/**
 * The question's embedding for one request. The topic check (guardrails)
 * and the cache both ask for it; the first ask makes the call, with the
 * topics that still need a vector, and the second gets the same result.
 */
export class RequestEmbedding {
  private last: { query: string; result: Promise<EmbedOutcome> } | undefined;

  constructor(
    private readonly service: EmbeddingService,
    private readonly billing: BillingSession | undefined,
    private readonly signal: AbortSignal,
    private readonly timings: Record<string, number>,
  ) {}

  get available(): boolean {
    return this.service.available;
  }

  /**
   * The question's vector, and one per topic. Asked again for the same
   * question without topics (the cache, after the topic check), it returns
   * the first answer, success or failure: no second call.
   */
  get(query: string, topics: readonly string[] = []): Promise<EmbedOutcome> {
    if (this.last?.query === query && topics.length === 0) return this.last.result;
    const result = this.service.run(query, topics, this.billing, this.signal, this.timings);
    this.last = { query, result };
    return result;
  }
}

function fits(
  billing: BillingSession,
  price: Parameters<typeof costOf>[0],
  bound: number,
): boolean {
  const { microInr, tokens } = billing.admission.headroom;
  if (tokens !== null && tokens < bound) return false;
  if (microInr === null) return true;
  const cost = toMicroInr(
    costOf(price, { promptTokens: bound, cachedPromptTokens: 0, completionTokens: 0 }).inrUnits,
  );
  return cost <= microInr;
}

const clip = (text: string) =>
  text.length > MAX_EMBED_CHARS ? text.slice(0, MAX_EMBED_CHARS) : text;

/** emb:<model>:<dims>:<sha256 of task prefix + text>. */
export const topicKey = (model: EmbeddingModelSpec, text: string) =>
  `emb:${model.id}:${model.dimensions}:${createHash('sha256')
    .update(SIMILARITY_TASK_PREFIX + clip(text))
    .digest('hex')}`;

function fromBytes(buf: Buffer, dimensions: number): Float32Array | undefined {
  if (buf.byteLength !== dimensions * 4) return undefined;
  // Copy: a Buffer may share a pooled ArrayBuffer at an unaligned offset.
  const copy = new Uint8Array(buf);
  return new Float32Array(copy.buffer, 0, dimensions);
}
