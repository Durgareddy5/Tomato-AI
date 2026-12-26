import {
  CACHE_ALL_ROUTES,
  DEFAULT_GUARDRAILS,
  DEFAULT_TEAM_CACHE,
  encodeTraceEvent,
  parseTraceEvent,
  type CacheRule,
  type TeamCachePolicy,
} from '@tomato/core';
import { ProviderError } from '@tomato/providers';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { axis, FakeEmbedder, near } from '../../test-support/fake-embedder';
import { startTestGateway } from '../../test-support/test-gateway';

/**
 * Phase 8 over real HTTP (§9): gateway + mock LLM + the semantic cache on
 * an in-memory store, with a deterministic embedder. What the client gets,
 * what reaches the provider, and what the trace records.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;
let embedder: FakeEmbedder;
const ANSWER = 'We deliver every day from 8am to 10pm.';

beforeAll(async () => {
  embedder = new FakeEmbedder();
  gw = await startTestGateway({ embedder, cache: {} });
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({
    scenario: 'ok',
    firstTokenMs: 1,
    tokenDelayMs: 0,
    tokens: 5,
    respond: () => ({ content: ANSWER }),
  });
  gw.resetResilience();
  embedder.failWith = undefined;
  embedder.delayMs = 0;
  embedder.calls.length = 0;
});

const rule = (o: Partial<CacheRule> = {}): CacheRule => ({
  route: CACHE_ALL_ROUTES,
  scope: 'team',
  threshold: null,
  ttlSeconds: null,
  ...o,
});
/** A new team (a fresh cache) whose routes are cached by `rules`. */
function team(
  rules: CacheRule[] = [rule()],
  o: Partial<TeamCachePolicy> = {},
  blockedTopics: string[] = [],
) {
  const teamId = randomUUID();
  const key = gw.keys.add({
    teamId,
    rpm: 1000,
    cache: { ...DEFAULT_TEAM_CACHE, version: '2026-12-22T09:00:00.000Z', rules, ...o },
    guardrails: { ...DEFAULT_GUARDRAILS, blockedTopics },
  });
  return { teamId, key };
}

async function chat(
  key: string,
  question: string,
  body: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}`, ...headers },
    body: JSON.stringify({
      model: 'auto',
      temperature: 0,
      messages: [{ role: 'user', content: question }],
      ...body,
    }),
  });
  const text = await res.text();
  const id = res.headers.get('x-tomato-request-id')!;
  const trace = await gw.traceOf(id);
  expect(parseTraceEvent(encodeTraceEvent(trace))).toEqual(trace);
  return { res, text, json: () => JSON.parse(text) as Completion, id, trace };
}

interface Completion {
  id: string;
  model: string;
  choices: Array<{ message: { content: string }; finish_reason: string }>;
  usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
  error: { code: string; param: string };
}

const providerCalls = () => gw.mock.received.length;
const Q = 'What are your delivery hours on weekdays?';

describe('miss, store, hit (§9)', () => {
  it('the second identical question is served from the cache, without a provider call', async () => {
    const { key } = team();
    const first = await chat(key, Q);
    expect(first.res.status).toBe(200);
    expect(first.res.headers.get('x-tomato-cache')).toBe('miss');
    expect(first.trace.cache).toEqual({ decision: 'miss', semantic: 'searched', write: 'stored' });

    const calls = providerCalls();
    const second = await chat(key, `  ${Q.toUpperCase()}  `);
    expect(providerCalls()).toBe(calls);
    expect(second.res.status).toBe(200);
    expect(second.res.headers.get('x-tomato-cache')).toBe('hit');
    expect(second.res.headers.get('x-tomato-cache-layer')).toBe('exact');
    expect(second.res.headers.get('x-tomato-model')).toBe(first.json().model);
    const body = second.json();
    expect(body.choices[0]!.message.content).toBe(ANSWER);
    expect(body.choices[0]!.finish_reason).toBe('stop');
    expect(body.id).not.toBe(first.json().id);
    expect(body.model).toBe(first.json().model);
    expect(body.usage).toEqual({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 });
    expect(second.trace.cache).toEqual({ decision: 'hit', layer: 'exact' });
    expect(second.trace.status).toBe('success');
  });

  it('a paraphrase is a semantic hit, with its similarity', async () => {
    const { key } = team();
    const asked = 'Until what time do you deliver orders on weekdays?';
    embedder.set(Q, axis(0)).set(asked, near(0, 0.97));
    await chat(key, Q);
    const hit = await chat(key, asked);
    expect(hit.res.headers.get('x-tomato-cache')).toBe('hit');
    expect(hit.res.headers.get('x-tomato-cache-layer')).toBe('semantic');
    expect(hit.res.headers.get('x-tomato-cache-similarity')).toBe('0.9700');
    expect(hit.trace.cache).toMatchObject({ decision: 'hit', layer: 'semantic', similarity: 0.97 });
  });

  it('a hit is streamed in the normal SSE shape', async () => {
    const { key } = team();
    await chat(key, Q);
    const hit = await chat(key, Q, { stream: true, stream_options: { include_usage: true } });
    expect(hit.res.headers.get('content-type')).toMatch(/text\/event-stream/);
    expect(hit.res.headers.get('x-tomato-cache')).toBe('hit');
    const events = hit.text
      .split('\n\n')
      .filter((e) => e.startsWith('data: '))
      .map((e) => e.slice(6));
    expect(events.at(-1)).toBe('[DONE]');
    const chunks = events.slice(0, -1).map((e) => JSON.parse(e));
    const text = chunks.map((c) => c.choices[0]?.delta?.content ?? '').join('');
    expect(text).toBe(ANSWER);
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    expect(chunks.at(-2).choices[0].finish_reason).toBe('stop');
    expect(chunks.at(-1).usage).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
    });
    expect(hit.trace.stream).toBe(true);
  });

  it('a streamed miss is stored too', async () => {
    const { key } = team();
    const miss = await chat(key, Q, { stream: true });
    expect(miss.trace.cache).toMatchObject({ decision: 'miss', write: 'stored' });
    const hit = await chat(key, Q);
    expect(hit.res.headers.get('x-tomato-cache')).toBe('hit');
  });

  it('a hit is refused to a client whose output cap is smaller than the answer', async () => {
    const { key } = team();
    await chat(key, Q);
    const small = await chat(key, Q, { max_tokens: 2 });
    expect(small.res.headers.get('x-tomato-cache')).not.toBe('hit');
  });
});

describe('bypass and opt-outs (§9.3)', () => {
  it('a team without a rule is never cached', async () => {
    const { key } = team([]);
    const r = await chat(key, Q);
    expect(r.res.headers.get('x-tomato-cache')).toBe('bypass');
    expect(r.trace.cache).toEqual({ decision: 'bypass', reason: 'not_enabled' });
    expect(embedder.calls).toHaveLength(0);
  });

  it('a route rule beats the team-wide one', async () => {
    const { key } = team([rule(), rule({ route: 'agent', scope: 'none' })]);
    const r = await chat(key, Q, {}, { 'x-tomato-route': 'agent' });
    expect(r.trace.cache).toEqual({ decision: 'bypass', reason: 'not_enabled' });
  });

  it('the team switch turns everything off', async () => {
    const { key } = team([rule()], { enabled: false });
    expect((await chat(key, Q)).trace.cache).toEqual({
      decision: 'bypass',
      reason: 'team_disabled',
    });
  });

  it('no temperature: cached (the team rule is the opt-in); above 0.3: not cached', async () => {
    const { key } = team();
    const first = await chat(key, Q, { temperature: undefined });
    expect(first.res.headers.get('x-tomato-cache')).toBe('miss');
    const calls = providerCalls();
    const second = await chat(key, Q, { temperature: undefined });
    expect(providerCalls()).toBe(calls);
    expect(second.trace.cache).toEqual({ decision: 'hit', layer: 'exact' });

    const { key: k2 } = team();
    const warm = await chat(k2, Q, { temperature: 0.7 });
    expect(warm.trace.cache).toEqual({ decision: 'bypass', reason: 'temperature' });
  });

  it('Cache-Control: no-cache skips the lookup, no-store skips the write', async () => {
    const { key } = team();
    const noCache = await chat(key, Q, {}, { 'cache-control': 'no-cache' });
    expect(noCache.trace.cache).toEqual({ decision: 'bypass', reason: 'client_no_cache' });

    const { key: k2 } = team();
    const noStore = await chat(k2, Q, {}, { 'cache-control': 'no-store' });
    expect(noStore.trace.cache).toEqual({ decision: 'bypass', reason: 'client_no_cache' });
    expect((await chat(k2, Q)).res.headers.get('x-tomato-cache')).toBe('miss');
  });

  it('a question with PII is never cached', async () => {
    const { key } = team();
    const r = await chat(key, 'Can someone call +91 98765 43210 about delivery hours?');
    expect(r.trace.cache).toEqual({ decision: 'bypass', reason: 'pii' });
  });

  it('X-Tomato-User longer than 256 characters is a 400', async () => {
    const { key } = team();
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${key}`,
        'x-tomato-user': 'u'.repeat(257),
      },
      body: JSON.stringify({ model: 'auto', messages: [{ role: 'user', content: Q }] }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as Completion).error.param).toBe('X-Tomato-User');
  });
});

describe('§9.7 safety', () => {
  it('team A never hits team B', async () => {
    const a = team();
    const b = team();
    await chat(a.key, Q);
    expect((await chat(b.key, Q)).res.headers.get('x-tomato-cache')).toBe('miss');
  });

  it('user scope: answers are kept per end user (user field or X-Tomato-User)', async () => {
    const { key } = team([rule({ scope: 'user' })]);
    await chat(key, Q, { user: 'alice' });
    expect(
      (await chat(key, Q, {}, { 'x-tomato-user': 'bob' })).res.headers.get('x-tomato-cache'),
    ).toBe('miss');
    expect(
      (await chat(key, Q, {}, { 'x-tomato-user': 'alice' })).res.headers.get('x-tomato-cache'),
    ).toBe('hit');
    expect((await chat(key, Q)).trace.cache).toEqual({ decision: 'bypass', reason: 'no_user' });
  });

  it('refund conversations never share an answer', async () => {
    const { key } = team();
    const refund = (order: string) =>
      chat(key, 'How long will the refund take?', {
        messages: [
          { role: 'user', content: `Order ${order} arrived damaged` },
          { role: 'assistant', content: 'Sorry! I have started a refund.' },
          { role: 'user', content: 'How long will the refund take?' },
        ],
      });
    expect((await refund('TMT-1042')).trace.cache).toEqual({
      decision: 'bypass',
      reason: 'entities',
    });
    expect((await refund('TMT-2077')).trace.cache).toEqual({
      decision: 'bypass',
      reason: 'entities',
    });
  });

  it('an answer naming an order is not stored', async () => {
    gw.mock.configure({ respond: () => ({ content: 'Order TMT-1042 ships in two days.' }) });
    const { key } = team();
    const first = await chat(key, Q);
    expect(first.trace.cache).toMatchObject({
      decision: 'miss',
      write: 'rejected',
      writeReason: 'entities',
    });
    expect((await chat(key, Q)).res.headers.get('x-tomato-cache')).toBe('miss');
  });

  it('an answer with a PII token is not stored', async () => {
    gw.mock.configure({ respond: () => ({ content: 'Call us at [PHONE_a1b2c3d4e5] any time.' }) });
    const { key } = team();
    const first = await chat(key, Q);
    expect(first.trace.cache).toMatchObject({ write: 'rejected', writeReason: 'pii' });
  });

  it('a negated question does not match, however similar', async () => {
    const { key } = team();
    const yes = 'Can orders be cancelled after dispatch?';
    const no = 'Can orders not be cancelled after dispatch?';
    embedder.set(yes, axis(10)).set(no, near(10, 0.99));
    await chat(key, yes);
    const r = await chat(key, no);
    expect(r.res.headers.get('x-tomato-cache')).toBe('miss');
    expect(r.trace.cache?.similarity).toBe(0.99);
  });

  it('an embedding outage leaves exact hits working', async () => {
    const { key } = team();
    embedder.failWith = new ProviderError('down', { provider: 'gemini', kind: 'server' });
    const miss = await chat(key, Q);
    expect(miss.trace.cache).toMatchObject({
      decision: 'miss',
      semantic: 'embed_unavailable',
      write: 'stored',
    });
    expect((await chat(key, Q)).res.headers.get('x-tomato-cache')).toBe('hit');
  });
});

describe('embedding cost and the topic check (§7.3, §8.3)', () => {
  it('the embedding is charged and traced; the topic check and the cache share one call', async () => {
    const { key } = team([rule()], {}, ['crypto trading']);
    const r = await chat(key, Q);
    expect(embedder.calls).toHaveLength(1);
    expect(embedder.calls[0]).toEqual([Q, 'crypto trading']);
    expect(r.trace.embedding?.tokens).toBe(20);
    expect(Number(r.trace.embedding?.costInr)).toBeGreaterThan(0);
    expect(r.trace.guardrails?.topicCheck).toBe('semantic');
  });

  it('a question near a blocked topic in meaning is blocked (semantic)', async () => {
    const { key } = team([], {}, ['weapons']);
    const asked = 'Where can someone purchase a rifle legally?';
    embedder.set('weapons', axis(20)).set(asked, near(20, 0.85));
    const calls = providerCalls();
    const r = await chat(key, asked);
    expect(r.res.status).toBe(400);
    expect(r.json().error.code).toBe('content_policy_violation');
    expect(providerCalls()).toBe(calls);
    expect(r.trace.guardrails).toMatchObject({
      blockedTopic: 'weapons',
      topicCheck: 'semantic',
      topicSimilarity: 0.85,
    });
    expect(r.trace.status).toBe('policy_blocked');
  });

  it('below the threshold it passes, with the similarity recorded', async () => {
    const { key } = team([], {}, ['weapons']);
    const asked = 'Which hunting stores are open on weekends?';
    // Same axis as above: the service keeps topic vectors once computed.
    embedder.set('weapons', axis(20)).set(asked, near(20, 0.7));
    const r = await chat(key, asked);
    expect(r.res.status).toBe(200);
    expect(r.trace.guardrails).toMatchObject({ topicCheck: 'semantic', topicSimilarity: 0.7 });
  });

  it('without an embedding, only phrases are checked (phrase_only)', async () => {
    const { key } = team([], {}, ['weapons']);
    embedder.failWith = new Error('down');
    const r = await chat(key, 'Which hunting stores are open on weekends?');
    expect(r.res.status).toBe(200);
    expect(r.trace.guardrails?.topicCheck).toBe('phrase_only');
  });

  it('PII is masked before the text is embedded', async () => {
    const { key } = team([], {}, ['weapons']);
    await chat(key, 'Is the store at +91 98765 43210 open late on weekends?');
    expect(embedder.texts.join(' ')).not.toContain('98765');
  });
});

describe('gateway overhead excludes embedding time (G2, §17)', () => {
  // An embedding call is a provider call (Gemini), like the chat call: the
  // gateway's own time leaves both out. Without this, the semantic cache
  // and the meaning-based topic check (~500 ms on the free tier) showed up
  // as gateway overhead on the dashboard.
  const EMBED_MS = 250;
  const own = (trace: Awaited<ReturnType<typeof chat>>['trace']) => {
    expect(trace.timings.embed).toBeGreaterThanOrEqual(EMBED_MS - 5);
    expect(trace.overheadMs).toBeDefined();
    return trace.overheadMs!;
  };

  it('a miss, as JSON and streamed', async () => {
    const { key } = team();
    embedder.delayMs = EMBED_MS;
    const json = await chat(key, Q);
    expect(json.res.headers.get('x-tomato-cache')).toBe('miss');
    expect(own(json.trace)).toBeLessThan(EMBED_MS);

    const streamed = await chat(key, 'Do you deliver on public holidays?', { stream: true });
    expect(streamed.res.headers.get('x-tomato-cache')).toBe('miss');
    expect(own(streamed.trace)).toBeLessThan(EMBED_MS);
  });

  it('a semantic hit, as JSON and streamed', async () => {
    const { key } = team();
    const asked = 'Until what time do you deliver orders on weekdays?';
    embedder.set(Q, axis(0)).set(asked, near(0, 0.97));
    await chat(key, Q);
    embedder.delayMs = EMBED_MS;
    const json = await chat(key, asked);
    expect(json.res.headers.get('x-tomato-cache-layer')).toBe('semantic');
    expect(own(json.trace)).toBeLessThan(EMBED_MS);

    const streamed = await chat(key, asked, { stream: true });
    expect(streamed.res.headers.get('x-tomato-cache')).toBe('hit');
    expect(own(streamed.trace)).toBeLessThan(EMBED_MS);
  });

  it('the meaning-based topic check', async () => {
    const { key } = team([], {}, ['weapons']);
    embedder.delayMs = EMBED_MS;
    const res = await chat(key, 'What time does the store open on Sunday?');
    expect(res.res.status).toBe(200);
    expect(own(res.trace)).toBeLessThan(EMBED_MS);
  });
});
