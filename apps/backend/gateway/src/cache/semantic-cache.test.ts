import type { EffectiveCacheRule } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import { GEMINI_EMBEDDING_MODEL, type ChatRequest } from '@tomato/providers';
import { Writable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import { catalogPricingStore } from '../test-support/catalog-prices';
import { axis, FakeEmbedder, near } from '../test-support/fake-embedder';
import { MemoryCacheStore, type CacheStore } from './cache-store';
import { EmbeddingService } from './embedding-service';
import { SemanticCache, type LookupInput, type WritePlan } from './semantic-cache';

const logger = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const pricing = await catalogPricingStore([GEMINI_EMBEDDING_MODEL]);

const RULE: EffectiveCacheRule = {
  scope: 'team',
  threshold: 0.95,
  ttlSeconds: 3600,
  source: 'route',
};
const TEAM_A = '00000000-0000-4000-8000-00000000000a';
const TEAM_B = '00000000-0000-4000-8000-00000000000b';
const ANSWER = {
  content: 'We deliver from 8am to 10pm.',
  provider: 'groq',
  model: 'gpt-oss-20b',
  completionTokens: 9,
};

let clock: number;
let store: MemoryCacheStore;
let embedder: FakeEmbedder;
let embeddings: EmbeddingService;
let cache: SemanticCache;

beforeEach(() => {
  clock = Date.parse('2026-12-22T10:00:00Z');
  store = new MemoryCacheStore(() => clock);
  embedder = new FakeEmbedder();
  embeddings = new EmbeddingService({
    embedder,
    redis: undefined,
    pricing,
    timeoutMs: 1000,
    logger,
    now: () => clock,
  });
  cache = new SemanticCache({ store, logger, readTimeoutMs: 100, now: () => clock });
});

const request = (question: string, o: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  temperature: 0,
  messages: [{ role: 'user', content: question }],
  ...o,
});
const input = (
  question: string,
  o: Partial<LookupInput> = {},
  r: Partial<ChatRequest> = {},
): LookupInput => ({
  request: request(question, r),
  rule: RULE,
  teamEnabled: true,
  teamId: TEAM_A,
  teamVersion: '2026-12-22T09:00:00.000Z',
  policy: { id: 'platform', updatedAt: '1798000000000000', entries: [] },
  userId: undefined,
  clientOptOut: false,
  piiFound: false,
  embedding: embeddings.forRequest(undefined, new AbortController().signal, {}),
  ...o,
});

/** Waits for the background write. */
const flush = () => new Promise((r) => setTimeout(r, 0));

async function storeAnswer(
  question: string,
  o: Partial<LookupInput> = {},
  content = ANSWER.content,
) {
  const found = await cache.lookup(input(question, o), {});
  expect(found.kind).toBe('miss');
  cache.store((found as { plan: WritePlan }).plan, { ...ANSWER, content });
  await flush();
}

describe('SemanticCache lookup', () => {
  it('miss, store, then an exact hit for the same question written differently', async () => {
    await storeAnswer('What are your delivery hours?');
    const timings: Record<string, number> = {};
    const hit = await cache.lookup(input('  what are your DELIVERY hours '), timings);
    expect(hit.kind).toBe('hit');
    expect(hit.trace).toEqual({ decision: 'hit', layer: 'exact' });
    if (hit.kind === 'hit') expect(hit.answer.content).toBe(ANSWER.content);
    expect(timings.cache).toBeGreaterThanOrEqual(0);
    expect(timings.cache_exact).toBeGreaterThanOrEqual(0);
    expect([...store.entries.values()][0]!.hits).toBe(1);
  });

  it('a semantic hit for a paraphrase above the threshold', async () => {
    embedder.set('What are your delivery hours?', axis(0));
    embedder.set('Until what time do you deliver orders?', near(0, 0.96));
    await storeAnswer('What are your delivery hours?');
    const hit = await cache.lookup(input('Until what time do you deliver orders?'), {});
    expect(hit.trace).toEqual({
      decision: 'hit',
      layer: 'semantic',
      similarity: 0.96,
      semantic: 'searched',
    });
  });

  it('no hit below the threshold; the miss records the best similarity', async () => {
    embedder.set('What are your delivery hours?', axis(0));
    embedder.set('Until what time do you deliver orders?', near(0, 0.94));
    await storeAnswer('What are your delivery hours?');
    const miss = await cache.lookup(input('Until what time do you deliver orders?'), {});
    expect(miss.kind).toBe('miss');
    expect(miss.trace).toEqual({ decision: 'miss', semantic: 'searched', similarity: 0.94 });
  });

  it('uses the rule threshold', async () => {
    embedder.set('What are your delivery hours?', axis(0));
    embedder.set('Until what time do you deliver orders?', near(0, 0.96));
    await storeAnswer('What are your delivery hours?');
    const strict = await cache.lookup(
      input('Until what time do you deliver orders?', { rule: { ...RULE, threshold: 0.98 } }),
      {},
    );
    expect(strict.kind).toBe('miss');
  });

  describe('§9.7: a similar-looking question is not the same question', () => {
    it.each([
      [
        'negation',
        'Can orders be cancelled after dispatch?',
        'Can orders not be cancelled after dispatch?',
      ],
      [
        'calendar',
        'What are the delivery hours on Sunday?',
        'What are the delivery hours on Monday?',
      ],
      ['numbers', 'Do you sell the 5 kg rice bag?', 'Do you sell the 10 kg rice bag?'],
      [
        'word swap',
        'How spicy is the paneer tikka masala?',
        'How spicy is the chicken tikka masala?',
      ],
      ['script', 'refund kitne din mein aata hai', 'रिफंड कितने दिन में आता है'],
    ])('%s: no hit even at similarity 0.99', async (_what, cached, asked) => {
      embedder.set(cached, axis(0));
      embedder.set(asked, near(0, 0.99));
      await storeAnswer(cached);
      expect((await cache.lookup(input(asked), {})).kind).toBe('miss');
    });

    it('team A never gets an answer of team B, even for the same question', async () => {
      await storeAnswer('What are your delivery hours?', { teamId: TEAM_B });
      const a = await cache.lookup(input('What are your delivery hours?', { teamId: TEAM_A }), {});
      expect(a.kind).toBe('miss');
    });

    it('user scope: one end user never gets another one’s answer', async () => {
      const rule = { ...RULE, scope: 'user' as const };
      await storeAnswer('What are your delivery hours?', { rule, userId: 'alice' });
      expect(
        (await cache.lookup(input('What are your delivery hours?', { rule, userId: 'bob' }), {}))
          .kind,
      ).toBe('miss');
      expect(
        (await cache.lookup(input('What are your delivery hours?', { rule, userId: 'alice' }), {}))
          .kind,
      ).toBe('hit');
      // and the team-scope entry space is separate too
      expect((await cache.lookup(input('What are your delivery hours?'), {})).kind).toBe('miss');
      expect([...store.entries.values()][0]!.userHash).toBeDefined();
    });

    it('refund contexts never cross-hit: questions about an order are not cached at all', async () => {
      const refund = (order: string) =>
        input(
          'How long does the refund take?',
          {},
          {
            messages: [
              { role: 'user', content: `Order ${order} arrived damaged` },
              { role: 'assistant', content: 'Sorry about that. I have raised a refund.' },
              { role: 'user', content: 'How long does the refund take?' },
            ],
          },
        );
      const first = await cache.lookup(refund('TMT-1042'), {});
      expect(first.trace).toEqual({ decision: 'bypass', reason: 'entities' });
      expect((await cache.lookup(refund('TMT-2077'), {})).kind).toBe('bypass');
      expect(store.entries.size).toBe(0);
    });

    it('a different conversation before the same question is a different entry', async () => {
      const withSystem = (content: string) => ({
        messages: [
          { role: 'system' as const, content },
          { role: 'user' as const, content: 'What are your delivery hours?' },
        ],
      });
      const found = await cache.lookup(
        input('x', {}, withSystem('You are the Bengaluru store.')),
        {},
      );
      cache.store((found as { plan: WritePlan }).plan, ANSWER);
      await flush();
      const other = await cache.lookup(input('x', {}, withSystem('You are the Mumbai store.')), {});
      expect(other.kind).toBe('miss');
    });

    it('a new team policy version makes older entries unreachable', async () => {
      await storeAnswer('What are your delivery hours?');
      const after = await cache.lookup(
        input('What are your delivery hours?', { teamVersion: '2026-12-22T11:00:00.000Z' }),
        {},
      );
      expect(after.kind).toBe('miss');
    });
  });

  it('short questions match exactly only (no embedding call)', async () => {
    await storeAnswer('Delivery hours?');
    expect(embedder.calls).toHaveLength(0);
    const miss = await cache.lookup(input('Delivery timings?'), {});
    expect(miss.trace).toEqual({ decision: 'miss', semantic: 'short_query' });
    expect((await cache.lookup(input('delivery hours'), {})).kind).toBe('hit');
  });

  it('a hit is refused to a client whose output cap is smaller than the answer', async () => {
    await storeAnswer('What are your delivery hours?');
    const small = await cache.lookup(
      input('What are your delivery hours?', {}, { max_tokens: 5 }),
      {},
    );
    expect(small.kind).toBe('miss');
    const enough = await cache.lookup(
      input('What are your delivery hours?', {}, { max_completion_tokens: 9 }),
      {},
    );
    expect(enough.kind).toBe('hit');
  });

  it('expired entries are never served', async () => {
    await storeAnswer('What are your delivery hours?', { rule: { ...RULE, ttlSeconds: 60 } });
    clock += 60_000;
    expect((await cache.lookup(input('What are your delivery hours?'), {})).kind).toBe('miss');
  });

  it('without embeddings: exact only, recorded as embed_unavailable', async () => {
    await storeAnswer('What are your delivery hours?', { embedding: undefined });
    expect([...store.entries.values()][0]!.embedding).toBeUndefined();
    const miss = await cache.lookup(
      input('Until what time do you deliver orders?', { embedding: undefined }),
      {},
    );
    expect(miss.trace).toEqual({ decision: 'miss', semantic: 'embed_unavailable' });
    expect(
      (await cache.lookup(input('What are your delivery hours?', { embedding: undefined }), {}))
        .kind,
    ).toBe('hit');
  });

  it('a store outage is a miss, never an error', async () => {
    store.failing = true;
    const miss = await cache.lookup(input('What are your delivery hours?'), {});
    expect(miss.trace).toEqual({ decision: 'miss', semantic: 'store_unavailable' });
    // and the write fails quietly
    cache.store((miss as { plan: WritePlan }).plan, ANSWER);
    await flush();
  });

  it('a slow store is a miss after readTimeoutMs', async () => {
    const slow: CacheStore = {
      exact: () => new Promise(() => undefined),
      search: () => new Promise(() => undefined),
      put: async () => true,
      recordHit: async () => undefined,
    };
    const c = new SemanticCache({ store: slow, logger, readTimeoutMs: 20 });
    const t = performance.now();
    const miss = await c.lookup(input('What are your delivery hours?'), {});
    expect(miss.kind).toBe('miss');
    expect(performance.now() - t).toBeLessThan(500);
  });

  it('the same answer stored twice keeps the first entry', async () => {
    const a = await cache.lookup(input('What are your delivery hours?'), {});
    const b = await cache.lookup(input('What are your delivery hours?'), {});
    cache.store((a as { plan: WritePlan }).plan, ANSWER);
    cache.store((b as { plan: WritePlan }).plan, { ...ANSWER, content: 'second' });
    await flush();
    expect(store.entries.size).toBe(1);
    expect([...store.entries.values()][0]!.content).toBe(ANSWER.content);
  });

  it.each<[string, Partial<LookupInput>, Partial<ChatRequest>]>([
    ['not_enabled', { rule: { ...RULE, scope: 'none' } }, {}],
    ['team_disabled', { teamEnabled: false }, {}],
    ['client_no_cache', { clientOptOut: true }, {}],
    ['temperature', {}, { temperature: 0.9 }],
    ['pii', { piiFound: true }, {}],
  ])('bypass (%s): no lookup, no embedding', async (reason, o, r) => {
    const found = await cache.lookup(input('What are your delivery hours?', o, r), {});
    expect(found.trace).toEqual({ decision: 'bypass', reason });
    expect(embedder.calls).toHaveLength(0);
  });
});

describe('SemanticCache.rejectionOf', () => {
  type Answer = Parameters<typeof SemanticCache.rejectionOf>[0];
  const ok: Answer = {
    content: 'We deliver from 8am to 10pm.',
    finishReason: 'stop',
    truncated: false,
    toolCalls: false,
    schemaOk: true,
    clientNoStore: false,
  };

  it('stores a finished plain answer', () => {
    expect(SemanticCache.rejectionOf(ok)).toBeUndefined();
  });

  it.each<[string, Partial<Answer>]>([
    ['client_no_store', { clientNoStore: true }],
    ['tool_calls', { toolCalls: true }],
    ['truncated', { truncated: true }],
    ['finish_reason', { finishReason: 'length' }],
    ['schema', { schemaOk: false }],
    ['empty', { content: '  ' }],
    ['empty', { content: null }],
    ['too_long', { content: 'a'.repeat(100_001) }],
    // §9.7: an answer naming an order, an amount or a date is someone's answer
    ['entities', { content: 'Your order TMT-1042 ships soon.' }],
    ['entities', { content: 'You will get ₹499 back.' }],
    ['entities', { content: 'It arrives on 24th December.' }],
    ['pii', { content: 'Call us at [PHONE_a1b2c3d4e5].' }],
    ['pii', { content: 'Write to help@tomato.example.' }],
  ])('rejects: %s', (reason, change) => {
    expect(SemanticCache.rejectionOf({ ...ok, ...change })).toBe(reason);
  });
});
