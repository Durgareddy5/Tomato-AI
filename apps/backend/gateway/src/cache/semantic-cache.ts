import {
  newId,
  type CacheSemanticOutcome,
  type EffectiveCacheRule,
  type TraceCache,
} from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { ChatRequest } from '@tomato/providers';
import type { RequestEmbedding } from './embedding-service';
import { cacheabilityOf, cacheKeysOf, type CacheKeyInput, type CacheKeys } from './cache-key';
import type { CacheStore, Candidate, StoredAnswer } from './cache-store';
import {
  contextSignalOf,
  guardViolation,
  matchFactsOf,
  MIN_SEMANTIC_WORDS,
  wordsOf,
} from './text-signals';

/**
 * The semantic cache (§9): read side before routing, write side after the
 * response. It can only ever turn a request into a hit or let it through:
 * every failure (Redis, Postgres, embedding) is a miss, never an error.
 */

export interface LookupInput {
  /** What goes upstream (PII already handled). */
  request: ChatRequest;
  rule: EffectiveCacheRule;
  teamEnabled: boolean;
  teamId: string;
  teamVersion: string;
  policy: CacheKeyInput['policy'];
  userId: string | undefined;
  /** Cache-Control: no-cache / no-store. */
  clientOptOut: boolean;
  piiFound: boolean;
  embedding: RequestEmbedding | undefined;
  /** The registry prompt version the request rendered (§11.1): versions never share entries. */
  promptVersion?: string | undefined;
}

/** What a miss needs to store the answer later. */
export interface WritePlan {
  teamId: string;
  scope: 'team' | 'user';
  keys: CacheKeys;
  query: string;
  vector: Float32Array | undefined;
  ttlSeconds: number;
}

export type Lookup =
  | { kind: 'hit'; answer: StoredAnswer; trace: TraceCache }
  | { kind: 'miss'; plan: WritePlan; trace: TraceCache }
  | { kind: 'bypass'; trace: TraceCache };

/** How many nearest entries are checked against the guards. */
const CANDIDATES = 5;

export interface SemanticCacheOptions {
  store: CacheStore;
  logger: Logger;
  /** Longest wait for Redis or Postgres on the read side; longer = miss. */
  readTimeoutMs: number;
  now?: () => number;
}

export class SemanticCache {
  private readonly now: () => number;

  constructor(private readonly o: SemanticCacheOptions) {
    this.now = o.now ?? Date.now;
  }

  async lookup(input: LookupInput, timings: Record<string, number>): Promise<Lookup> {
    const started = performance.now();
    try {
      return await this.find(input, timings);
    } finally {
      timings.cache = performance.now() - started;
    }
  }

  private async find(input: LookupInput, timings: Record<string, number>): Promise<Lookup> {
    const { request, rule } = input;
    const check = cacheabilityOf(request, {
      rule,
      teamEnabled: input.teamEnabled,
      clientOptOut: input.clientOptOut,
      userId: input.userId,
      piiFound: input.piiFound,
    });
    if (!check.cacheable)
      return { kind: 'bypass', trace: { decision: 'bypass', reason: check.reason } };

    const scope = rule.scope as 'team' | 'user';
    const keys = cacheKeysOf(request, check.query, {
      teamId: input.teamId,
      scope,
      userId: input.userId,
      teamVersion: input.teamVersion,
      policy: input.policy,
      promptVersion: input.promptVersion ?? null,
    });
    const cap = request.max_completion_tokens ?? request.max_tokens;
    const fitsCap = (a: StoredAnswer) => cap === undefined || a.completionTokens <= cap;

    // 1. Exact layer (Redis): no embedding, no Postgres.
    let t = performance.now();
    const exact = await this.bounded(this.o.store.exact(keys.exactKey));
    timings.cache_exact = performance.now() - t;
    if (exact.ok && exact.value && fitsCap(exact.value)) {
      this.countHit(exact.value.id);
      return { kind: 'hit', answer: exact.value, trace: { decision: 'hit', layer: 'exact' } };
    }

    // 2. The question's embedding, unless it is too short to trust (§9.4).
    let vector: Float32Array | undefined;
    let semantic: CacheSemanticOutcome = 'searched';
    if (wordsOf(check.query).length < MIN_SEMANTIC_WORDS) semantic = 'short_query';
    else if (!input.embedding) semantic = 'embed_unavailable';
    else {
      const e = await input.embedding.get(check.query);
      if (e.ok) vector = e.query;
      else semantic = e.reason;
    }

    // 3. Postgres: the exact entry (if Redis lost it), then the nearest ones.
    t = performance.now();
    const found = await this.bounded(
      this.o.store.search({
        teamId: input.teamId,
        fingerprint: keys.fingerprint,
        exactKey: keys.exactKey,
        vector,
        limit: CANDIDATES,
      }),
    );
    timings.cache_search = performance.now() - t;
    const plan: WritePlan = {
      teamId: input.teamId,
      scope,
      keys,
      query: check.query,
      vector: semantic === 'searched' ? vector : undefined,
      ttlSeconds: rule.ttlSeconds,
    };
    if (!found.ok) {
      return { kind: 'miss', plan, trace: { decision: 'miss', semantic: 'store_unavailable' } };
    }

    const facts = matchFactsOf(check.query);
    let best: number | undefined;
    for (const c of found.value) {
      if (c.similarity !== undefined) best = Math.max(best ?? -1, c.similarity);
      if (!fitsCap(c)) continue;
      if (c.exact) {
        this.countHit(c.id);
        return { kind: 'hit', answer: c, trace: { decision: 'hit', layer: 'exact', semantic } };
      }
      if (this.semanticMatch(c, rule.threshold, facts)) {
        this.countHit(c.id);
        return {
          kind: 'hit',
          answer: c,
          trace: { decision: 'hit', layer: 'semantic', similarity: round(c.similarity!), semantic },
        };
      }
    }
    return {
      kind: 'miss',
      plan,
      trace: { decision: 'miss', semantic, ...(best !== undefined && { similarity: round(best) }) },
    };
  }

  /** Similar enough, and nothing in the two questions contradicts it (§9.4). */
  private semanticMatch(
    c: Candidate,
    threshold: number,
    facts: ReturnType<typeof matchFactsOf>,
  ): boolean {
    if (c.similarity === undefined || c.similarity < threshold) return false;
    return guardViolation(facts, matchFactsOf(c.queryText)) === undefined;
  }

  /**
   * Whether the answer may be stored (§9.5): a finished, plain-text answer
   * with nothing that ties it to a person or a moment. undefined = store it.
   */
  static rejectionOf(answer: {
    content: string | null;
    finishReason: string | null | undefined;
    truncated: boolean;
    toolCalls: boolean;
    schemaOk: boolean;
    clientNoStore: boolean;
  }): string | undefined {
    if (answer.clientNoStore) return 'client_no_store';
    if (answer.toolCalls) return 'tool_calls';
    if (answer.truncated) return 'truncated';
    if (answer.finishReason !== 'stop') return 'finish_reason';
    if (!answer.schemaOk) return 'schema';
    const content = answer.content ?? '';
    if (content.trim() === '') return 'empty';
    if (content.length > 100_000) return 'too_long';
    const signal = contextSignalOf(content);
    if (signal) return signal === 'pii' ? 'pii' : 'entities';
    return undefined;
  }

  /** After the response: never awaited by the request. */
  store(plan: WritePlan, answer: Omit<StoredAnswer, 'id'>): void {
    this.o.store
      .put({
        ...answer,
        id: newId(),
        teamId: plan.teamId,
        scope: plan.scope,
        userHash: plan.keys.userHash,
        fingerprint: plan.keys.fingerprint,
        exactKey: plan.keys.exactKey,
        queryText: plan.query,
        embedding: plan.vector,
        createdAtMs: this.now(),
        ttlSeconds: plan.ttlSeconds,
      })
      .catch((error: unknown) =>
        this.o.logger.warn({ err: error }, 'cache write failed (the answer was already sent)'),
      );
  }

  private countHit(id: string): void {
    this.o.store.recordHit(id).catch(() => undefined);
  }

  /** A read that takes longer than readTimeoutMs, or fails, counts as no answer. */
  private async bounded<T>(work: Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<{ ok: false }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false }), this.o.readTimeoutMs);
    });
    try {
      return await Promise.race([work.then((value) => ({ ok: true as const, value })), timeout]);
    } catch (error) {
      this.o.logger.warn({ err: error }, 'cache read failed: treated as a miss');
      return { ok: false };
    } finally {
      clearTimeout(timer);
    }
  }
}

const round = (x: number) => Math.round(x * 10_000) / 10_000;
