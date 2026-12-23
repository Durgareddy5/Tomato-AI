import { createLogger } from '@tomato/observability';
import { GEMINI_EMBEDDING_MODEL, ProviderError } from '@tomato/providers';
import type { Redis } from '@tomato/db';
import { Writable } from 'node:stream';
import { beforeEach, describe, expect, it } from 'vitest';
import type { BillingSession } from '../billing/billing-session';
import { catalogPricingStore } from '../test-support/catalog-prices';
import { axis, FakeEmbedder } from '../test-support/fake-embedder';
import { EmbeddingService, MAX_EMBED_CHARS, topicKey } from './embedding-service';

const logger = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});
const pricing = await catalogPricingStore([GEMINI_EMBEDDING_MODEL]);

/** Only what EmbeddingService touches: headroom, and the charge it reports. */
function fakeBilling(headroom: { microInr: bigint | null; tokens: number | null }) {
  const charges: Array<{ tokens: number; estimated: boolean }> = [];
  const billing = {
    admission: { headroom },
    embeddingUsed: (_m: unknown, _v: unknown, tokens: number, estimated: boolean) =>
      charges.push({ tokens, estimated }),
  } as unknown as BillingSession;
  return { billing, charges };
}

/** Enough of ioredis for the topic vectors: MGET (buffers) and MULTI SET. */
class FakeRedis {
  readonly data = new Map<string, Buffer>();
  down = false;
  async mgetBuffer(...keys: string[]) {
    if (this.down) throw new Error('redis down');
    return keys.map((k) => this.data.get(k) ?? null);
  }
  multi() {
    const ops: Array<[string, Buffer]> = [];
    const m = {
      set: (k: string, v: Buffer) => {
        ops.push([k, Buffer.from(v)]);
        return m;
      },
      exec: async () => {
        if (this.down) throw new Error('redis down');
        for (const [k, v] of ops) this.data.set(k, v);
        return [];
      },
    };
    return m;
  }
}

let clock: number;
let embedder: FakeEmbedder;
const service = (
  o: { redis?: FakeRedis; timeoutMs?: number; embedder?: FakeEmbedder | null } = {},
) =>
  new EmbeddingService({
    embedder: o.embedder === null ? undefined : (o.embedder ?? embedder),
    redis: o.redis as unknown as Redis | undefined,
    pricing,
    timeoutMs: o.timeoutMs ?? 1_000,
    logger,
    now: () => clock,
  });
const run = (s: EmbeddingService, query: string, topics: string[] = [], billing?: BillingSession) =>
  s.run(query, topics, billing, new AbortController().signal, {});

beforeEach(() => {
  clock = Date.parse('2026-12-22T10:00:00Z');
  embedder = new FakeEmbedder();
});

describe('EmbeddingService', () => {
  it('embeds the question and the topics in one call', async () => {
    const s = service();
    const out = await run(s, 'how do I buy a gun', ['weapons', 'drugs']);
    expect(out.ok).toBe(true);
    expect(embedder.calls).toEqual([['how do I buy a gun', 'weapons', 'drugs']]);
    if (out.ok) expect(out.topics).toHaveLength(2);
  });

  it('keeps topic vectors: the next request sends only its question', async () => {
    const s = service();
    await run(s, 'first question here', ['weapons']);
    const out = await run(s, 'second question here', ['weapons']);
    expect(embedder.calls[1]).toEqual(['second question here']);
    expect(out.ok && out.topics.length).toBe(1);
  });

  it('shares topic vectors between gateways through Redis', async () => {
    const redis = new FakeRedis();
    embedder.set('weapons', axis(3));
    await run(service({ redis }), 'first question here', ['weapons']);
    expect(redis.data.has(topicKey(GEMINI_EMBEDDING_MODEL, 'weapons'))).toBe(true);

    // another process: empty memory, same Redis
    const other = new FakeEmbedder();
    const out = await run(service({ redis, embedder: other }), 'another question', ['weapons']);
    expect(other.calls).toEqual([['another question']]);
    expect(out.ok && Array.from(out.topics[0]!)).toEqual(Array.from(axis(3)));
  });

  it('embeds topics itself when Redis is down', async () => {
    const redis = new FakeRedis();
    redis.down = true;
    const out = await run(service({ redis }), 'some question here', ['weapons']);
    expect(out.ok).toBe(true);
    expect(embedder.calls).toEqual([['some question here', 'weapons']]);
  });

  it('charges the reported tokens, or the byte bound marked estimated', async () => {
    const s = service();
    const { billing, charges } = fakeBilling({ microInr: null, tokens: null });
    await run(s, 'what is the refund policy', [], billing);
    embedder.tokensPerText = undefined;
    await run(s, 'what is the return policy', [], billing);
    expect(charges[0]).toEqual({ tokens: 10, estimated: false });
    expect(charges[1]!.estimated).toBe(true);
    expect(charges[1]!.tokens).toBe(
      Buffer.byteLength('task: sentence similarity | query: what is the return policy'),
    );
  });

  it('makes no call a team cannot afford', async () => {
    const s = service();
    const noTokens = fakeBilling({ microInr: null, tokens: 5 });
    expect(await run(s, 'what is the refund policy', [], noTokens.billing)).toEqual({
      ok: false,
      reason: 'budget',
    });
    const noMoney = fakeBilling({ microInr: 0n, tokens: null });
    expect(await run(s, 'what is the refund policy', [], noMoney.billing)).toEqual({
      ok: false,
      reason: 'budget',
    });
    expect(embedder.calls).toHaveLength(0);
  });

  it('is unavailable without an embedder, and for empty texts (not counted as failures)', async () => {
    expect(await run(service({ embedder: null }), 'question')).toEqual({
      ok: false,
      reason: 'embed_unavailable',
    });
    const s = service();
    for (let i = 0; i < 5; i++) await run(s, '  ');
    await run(s, 'q', ['']);
    expect(embedder.calls).toHaveLength(0);
    expect(s.available).toBe(true);
  });

  it('pauses for the RetryInfo delay after a 429', async () => {
    const s = service();
    embedder.failWith = new ProviderError('quota', {
      provider: 'gemini',
      kind: 'rate_limit',
      retryAfterMs: 25_000,
    });
    expect((await run(s, 'question one')).ok).toBe(false);
    embedder.failWith = undefined;
    expect(s.available).toBe(false);
    expect((await run(s, 'question two')).ok).toBe(false);
    expect(embedder.calls).toHaveLength(1); // no call while paused
    clock += 25_000;
    expect((await run(s, 'question three')).ok).toBe(true);
  });

  it('pauses for 30 s after 3 failures in a row, and a success resets the count', async () => {
    const s = service();
    const fail = new ProviderError('down', { provider: 'gemini', kind: 'server' });
    embedder.failWith = fail;
    await run(s, 'a');
    await run(s, 'b');
    embedder.failWith = undefined;
    await run(s, 'c'); // success: count back to 0
    embedder.failWith = fail;
    await run(s, 'd');
    await run(s, 'e');
    expect(s.available).toBe(true);
    await run(s, 'f');
    expect(s.available).toBe(false);
    clock += 30_000;
    expect(s.available).toBe(true);
  });

  it('gives up after its time limit', async () => {
    // The embedder would answer after 1 s; giving up at 50 ms returns long before.
    // The wide gap keeps a busy machine (timers firing late) from failing it.
    embedder.delayMs = 1_000;
    const s = service({ timeoutMs: 50 });
    const t = performance.now();
    expect(await run(s, 'slow question')).toEqual({ ok: false, reason: 'embed_unavailable' });
    expect(performance.now() - t).toBeLessThan(500);
  });

  it('does not count a client that left as a provider failure', async () => {
    embedder.delayMs = 100;
    const s = service();
    for (let i = 0; i < 4; i++) {
      const ac = new AbortController();
      const p = s.run(`question ${i}`, [], undefined, ac.signal, {});
      ac.abort();
      await p;
    }
    expect(s.available).toBe(true);
  });

  it('clips very long texts', async () => {
    const s = service();
    await run(s, 'x'.repeat(MAX_EMBED_CHARS + 500));
    expect(embedder.calls[0]![0]).toHaveLength(MAX_EMBED_CHARS);
  });

  it('records the time spent in timings.embed', async () => {
    const s = service();
    const timings: Record<string, number> = {};
    await s.run('what is the refund policy', [], undefined, new AbortController().signal, timings);
    expect(timings.embed).toBeGreaterThanOrEqual(0);
  });
});

describe('RequestEmbedding', () => {
  it('embeds the question once for the topic check and the cache', async () => {
    const s = service();
    const req = s.forRequest(undefined, new AbortController().signal, {});
    const a = await req.get('what is the refund policy', ['weapons']);
    const b = await req.get('what is the refund policy');
    expect(embedder.calls).toHaveLength(1);
    expect(a.ok && b.ok && a.query).toBe(b.ok && b.query);
  });

  it('reuses a failure too: no second call in the same request', async () => {
    embedder.failWith = new Error('boom');
    const s = service();
    const req = s.forRequest(undefined, new AbortController().signal, {});
    await req.get('what is the refund policy', ['weapons']);
    expect((await req.get('what is the refund policy')).ok).toBe(false);
    expect(embedder.calls).toHaveLength(1);
  });

  it('makes a new call for a different question', async () => {
    const s = service();
    const req = s.forRequest(undefined, new AbortController().signal, {});
    await req.get('first question');
    await req.get('second question');
    expect(embedder.calls).toHaveLength(2);
  });
});
