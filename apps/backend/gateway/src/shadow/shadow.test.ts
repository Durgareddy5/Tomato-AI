import { createLogger } from '@tomato/observability';
import {
  MODEL_CATALOG,
  type ChatCompletion,
  type ChatRequest,
  type ProviderRegistry,
  UpstreamAbortedError,
} from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import type { RoutingPolicy } from '../routing/routing-policy.model';
import { catalogPricingStore } from '../test-support/catalog-prices';
import { agreementOf } from './agreement';
import { ShadowDispatcher, type ShadowOffer } from './shadow-dispatcher';

const text = (content: string) => ({ content, toolCalls: [] });

describe('agreementOf', () => {
  it('text: word overlap, ignoring case and punctuation', () => {
    expect(agreementOf(text('Refunds take 5 days.'), text('refunds take 5 days'))).toEqual({
      score: 1,
      kind: 'text',
    });
    expect(agreementOf(text('yes'), text('no')).score).toBe(0);
    expect(agreementOf(text('a b c d'), text('a b x y')).score).toBe(0.5);
  });

  it('JSON: the share of equal fields, key order ignored', () => {
    const a = text('{"decision":"refund","amount":449}');
    expect(agreementOf(a, text('{"amount":449,"decision":"refund"}'))).toEqual({
      score: 1,
      kind: 'json',
    });
    expect(agreementOf(a, text('{"decision":"refund","amount":"449"}')).score).toBe(0.5);
    expect(agreementOf(a, text('{"decision":"escalate"}')).score).toBe(0);
  });

  it('tool calls: same tools with the same arguments (as JSON)', () => {
    const call = (name: string, args: string) => ({
      content: null,
      toolCalls: [{ name, arguments: args }],
    });
    expect(
      agreementOf(call('get_order', '{"id":"T1","x":1}'), call('get_order', '{"x":1,"id":"T1"}')),
    ).toEqual({ score: 1, kind: 'tools' });
    expect(
      agreementOf(call('get_order', '{"id":"T1"}'), call('get_order', '{"id":"T2"}')).score,
    ).toBe(0);
    // One side answered in text: nothing in common.
    expect(agreementOf(call('get_order', '{}'), text('Your order is late')).score).toBe(0);
  });
});

// ------------------------------------------------------------------ dispatcher

const silent = createLogger({ service: 'test', level: 'silent' });
const CANDIDATE = MODEL_CATALOG.find((m) => m.provider !== 'mock')!;

function policy(weight: number, model = CANDIDATE.id): RoutingPolicy {
  return {
    id: 'p1',
    teamId: 't1',
    route: null,
    strategy: 'cheapest',
    timeoutMs: 10_000,
    updatedAt: '1',
    entries: [
      { position: 0, provider: 'mock', model: 'mock-fast', role: 'primary', weight: 100 },
      { position: 1, provider: CANDIDATE.provider, model, role: 'shadow', weight },
    ],
  };
}

const offer = (p: RoutingPolicy, i = 0): ShadowOffer => ({
  requestId: `req-${i}`,
  teamId: '00000000-0000-0000-0000-000000000001',
  route: 'support',
  policy: p,
  request: {
    model: 'mock-fast',
    messages: [{ role: 'user', content: 'hi' }],
    stream: true,
  } as ChatRequest,
  served: {
    provider: 'mock',
    model: 'mock-fast',
    latencyMs: 120,
    answer: text('hello there'),
    costInr: () => '0.01',
  },
  keepPreviews: false,
});

async function setup(
  opts: { fail?: boolean; hang?: boolean; aborted?: boolean; random?: () => number } = {},
) {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const sent: ChatRequest[] = [];
  const completion: ChatCompletion = {
    id: 'c',
    object: 'chat.completion',
    created: 0,
    model: CANDIDATE.id,
    choices: [
      {
        index: 0,
        message: { role: 'assistant', content: 'hello there friend' },
        finish_reason: 'stop',
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 },
  } as ChatCompletion;
  const registry = {
    catalog: { get: (id: string) => (id === CANDIDATE.id ? CANDIDATE : undefined) },
    get: () => ({
      complete: async (_spec: unknown, req: ChatRequest) => {
        sent.push(req);
        if (opts.hang) await new Promise(() => undefined);
        if (opts.fail) throw Object.assign(new Error('boom'), { kind: 'server_error' });
        if (opts.aborted) throw new UpstreamAbortedError(); // what the adapter throws when the signal fires
        return { completion, droppedParams: [] };
      },
    }),
  } as unknown as ProviderRegistry;
  const dispatcher = new ShadowDispatcher({
    registry,
    pricing: await catalogPricingStore(MODEL_CATALOG),
    db: {
      query: async (sql: string, params: unknown[] = []) => {
        queries.push({ sql, params });
        return { rows: [], rowCount: 1 } as never;
      },
    } as never,
    logger: silent,
    maxConcurrency: 1,
    maxQueue: 2,
    perMinute: 100,
    timeoutMs: 5_000,
    maxOutputTokens: 256,
    random: opts.random ?? (() => 0),
  });
  return { dispatcher, queries, sent };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

describe('ShadowDispatcher', () => {
  it('calls the candidate without streaming, capped, and records the platform charge and result', async () => {
    const { dispatcher, queries, sent } = await setup();
    dispatcher.offer(offer(policy(100)));
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      model: CANDIDATE.id,
      stream: false,
      max_completion_tokens: 256,
    });
    expect(sent[0]!.stream_options).toBeUndefined();

    const ledger = queries.find((q) => q.sql.includes('usage_ledger'))!;
    expect(ledger.params.slice(1, 5)).toEqual(['req-0', null, null, 'shadow']); // no team, no key
    const result = queries.find((q) => q.sql.includes('shadow_results'))!;
    expect(result.params[10]).toBe('ok');
    expect(result.params[16]).toBeCloseTo(0.8, 4); // "hello there" vs "hello there friend"
    expect(result.params[17]).toBe('text');
    expect(result.params[18]).toBeNull(); // no previews unless the team allows them
    expect(dispatcher.stats).toMatchObject({ sampled: 1, completed: 1 });
  });

  it('samples by the shadow entry weight and skips the served model itself', async () => {
    const { dispatcher, sent } = await setup({ random: () => 0.5 });
    dispatcher.offer(offer(policy(40))); // 50 >= 40: not sampled
    dispatcher.offer(offer(policy(100, 'mock-fast'))); // same model as served
    await settle();
    expect(sent).toHaveLength(0);
    expect(dispatcher.stats.sampled).toBe(0);
  });

  it('drops what does not fit the queue instead of waiting', async () => {
    const { dispatcher, sent } = await setup({ hang: true });
    for (let i = 0; i < 5; i++) dispatcher.offer(offer(policy(100), i));
    await settle();
    expect(sent).toHaveLength(1); // concurrency 1: one running, two queued
    expect(dispatcher.stats.dropped).toBe(2);
  });

  it('records a failed candidate as an error, with no charge', async () => {
    const { dispatcher, queries } = await setup({ fail: true });
    dispatcher.offer(offer(policy(100)));
    await settle();
    expect(queries.some((q) => q.sql.includes('usage_ledger'))).toBe(false);
    const result = queries.find((q) => q.sql.includes('shadow_results'))!;
    expect(result.params[10]).toBe('error');
    expect(result.params[11]).toBe('server_error');
    expect(result.params[16]).toBeNull();
  });

  it('records a candidate cut off by the shadow timeout as "timeout", not the error class name', async () => {
    const { dispatcher, queries } = await setup({ aborted: true });
    dispatcher.offer(offer(policy(100)));
    await settle();
    const result = queries.find((q) => q.sql.includes('shadow_results'))!;
    expect(result.params[10]).toBe('error');
    expect(result.params[11]).toBe('timeout');
  });
});
