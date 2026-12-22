import { MODEL_CATALOG, ModelCatalog, type ChatRequest, type ModelSpec } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { PricingStore } from '../billing/pricing-store';
import { catalogPriceVersions } from '../test-support/catalog-prices';
import { planRoute, type ModelHealth, type RouteInput } from './router';
import type { PolicyEntry, RoutingPolicy } from './routing-policy.model';

const catalog = new ModelCatalog(MODEL_CATALOG, new Set(['groq', 'gemini', 'mock'] as const));
const TODAY = new Date('2026-12-22T12:00:00Z');
const prices = new PricingStore(async () => catalogPriceVersions(MODEL_CATALOG));
await prices.init(MODEL_CATALOG, TODAY.getTime());
/** The prices in force on a date, as the PricingStore serves them. */
const pricesOn =
  (date: Date): RouteInput['priceOf'] =>
  (spec) =>
    prices.priceAt(spec, date.getTime()).price;

const entry = (
  position: number,
  provider: string,
  model: string,
  role: PolicyEntry['role'] = 'primary',
): PolicyEntry => ({
  position,
  provider,
  model,
  role,
  weight: 100,
});

/** The seeded platform default policy (migrations 003 + 004). */
const PLATFORM: RoutingPolicy = {
  id: 'platform',
  teamId: null,
  route: null,
  strategy: 'cheapest',
  timeoutMs: 60_000,
  updatedAt: '2026-12-22T00:00:00.000Z',
  entries: [
    entry(0, 'gemini', 'gemini-3.1-flash-lite'),
    entry(1, 'groq', 'openai/gpt-oss-20b'),
    entry(2, 'gemini', 'gemini-3.5-flash-lite', 'fallback'),
    entry(3, 'groq', 'qwen/qwen3.8-27b', 'fallback'),
  ],
};

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  messages: [{ role: 'user', content: 'hello' }],
  ...over,
});

function plan(over: Partial<RouteInput> = {}, health: Record<string, ModelHealth> = {}) {
  return planRoute({
    request: req(),
    policy: PLATFORM,
    catalog,
    health: (s: ModelSpec) => health[s.id] ?? 'healthy',
    latencyP50: () => undefined,
    priceOf: pricesOn(TODAY),
    pinned: false,
    ...over,
  });
}
const ids = (p: ReturnType<typeof plan>) => p.candidates.map((c) => c.id);

describe('model resolution', () => {
  it('"auto" routes by policy: cheapest primary first, then fallbacks in position order', () => {
    const p = plan();
    expect(p.resolution).toBe('auto');
    // gpt-oss-20b ($0.17/$0.36) is cheaper than 3.1-flash-lite ($0.25/$1.50)
    expect(ids(p)).toEqual([
      'openai/gpt-oss-20b',
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
      'qwen/qwen3.8-27b',
    ]);
  });

  it('an unknown model routes exactly like "auto"', () => {
    const p = plan({ request: req({ model: 'gpt-4o' }) });
    expect(p.resolution).toBe('unknown_model');
    expect(ids(p)).toEqual(ids(plan()));
  });

  it('an explicit catalog model is tried first, even if not in the policy; policy models follow', () => {
    const p = plan({ request: req({ model: 'gemini-3.6-flash' }) });
    expect(p.resolution).toBe('explicit');
    expect(ids(p)[0]).toBe('gemini-3.6-flash');
    expect(ids(p).slice(1)).toEqual(ids(plan()));
  });

  it('an explicit model that is also in the policy appears once', () => {
    const p = plan({ request: req({ model: 'gemini-3.5-flash-lite' }) });
    expect(ids(p).filter((id) => id === 'gemini-3.5-flash-lite')).toHaveLength(1);
    expect(ids(p)[0]).toBe('gemini-3.5-flash-lite');
  });
});

describe('strategies', () => {
  it('cheapest uses the price in force on the request date', () => {
    const policy: RoutingPolicy = {
      ...PLATFORM,
      entries: [entry(0, 'gemini', 'gemini-3.6-flash'), entry(1, 'groq', 'qwen/qwen3.8-27b')],
    };
    // 2026: 3.6-flash $0.75/$3.75 < qwen $0.80/$4.00. 2027: 3.6-flash $1.50/$7.50 > qwen.
    expect(ids(plan({ policy, priceOf: pricesOn(TODAY) }))).toEqual([
      'gemini-3.6-flash',
      'qwen/qwen3.8-27b',
    ]);
    expect(ids(plan({ policy, priceOf: pricesOn(new Date('2027-01-02T00:00:00Z')) }))).toEqual([
      'qwen/qwen3.8-27b',
      'gemini-3.6-flash',
    ]);
  });

  it('fastest uses p50 (TTFT for streams); unmeasured models go after measured ones', () => {
    const p50: Record<string, number> = { 'gemini-3.1-flash-lite': 300 };
    const p = plan({
      policy: { ...PLATFORM, strategy: 'fastest' },
      request: req({ stream: true }),
      latencyP50: (s, kind) => (kind === 'ttft' ? p50[s.id] : undefined),
    });
    expect(ids(p).slice(0, 2)).toEqual(['gemini-3.1-flash-lite', 'openai/gpt-oss-20b']);
  });

  it('quality ranks by tier; ties keep policy order', () => {
    const policy: RoutingPolicy = {
      ...PLATFORM,
      strategy: 'quality',
      entries: [
        entry(0, 'gemini', 'gemini-3.1-flash-lite'),
        entry(1, 'groq', 'openai/gpt-oss-120b'),
        entry(2, 'gemini', 'gemini-3.5-flash-lite'),
        entry(3, 'gemini', 'gemini-3.6-flash'),
      ],
    };
    expect(ids(plan({ policy }))).toEqual([
      'openai/gpt-oss-120b', // quality, position 1
      'gemini-3.6-flash', // quality, position 3
      'gemini-3.5-flash-lite', // balanced
      'gemini-3.1-flash-lite', // fast
    ]);
  });

  it('strategy ranks primaries only; fallbacks are never promoted above them', () => {
    // qwen is a fallback: even under quality it stays after the primaries
    const p = plan({ policy: { ...PLATFORM, strategy: 'quality' } });
    expect(ids(p).at(-1)).toBe('qwen/qwen3.8-27b');
  });
});

describe('eligibility (§6.2)', () => {
  it('skips models that cannot serve json_schema (gpt-oss-20b, qwen)', () => {
    const p = plan({
      request: req({ response_format: { type: 'json_schema', json_schema: { name: 'x' } } }),
    });
    // Only Gemini is left from the policy, so the cross-provider rule adds the
    // one Groq model that supports json_schema.
    expect(ids(p)).toEqual([
      'gemini-3.1-flash-lite',
      'gemini-3.5-flash-lite',
      'openai/gpt-oss-120b',
    ]);
    expect(p.crossProviderAdded).toBe(true);
    expect(p.skipped).toEqual([
      { model: 'openai/gpt-oss-20b', provider: 'groq', reason: 'no_json_schema' },
      { model: 'qwen/qwen3.8-27b', provider: 'groq', reason: 'no_json_schema' },
    ]);
  });

  it('skips models whose max output is too small for max_tokens', () => {
    const p = plan({ request: req({ max_tokens: 20_000 }) });
    expect(ids(p)).not.toContain('qwen/qwen3.8-27b'); // max 16,384
  });

  it('skips models whose context window is too small, keeps 1M-context Gemini', () => {
    const long = 'x'.repeat(4 * 200_000); // ~200k tokens
    const p = plan({ request: req({ messages: [{ role: 'user', content: long }] }) });
    expect(ids(p)).toEqual(['gemini-3.1-flash-lite', 'gemini-3.5-flash-lite']);
    expect(p.skipped.map((s) => s.reason)).toEqual(['context_window', 'context_window']);
  });

  it('skips OPEN breakers and 429 cool-downs; HALF-OPEN goes last', () => {
    const p = plan(
      {},
      {
        'openai/gpt-oss-20b': 'cooling_down',
        'gemini-3.1-flash-lite': 'half_open',
        'gemini-3.5-flash-lite': 'open',
      },
    );
    expect(ids(p)).toEqual(['qwen/qwen3.8-27b', 'gemini-3.1-flash-lite']);
    expect(p.skipped).toEqual([
      { model: 'openai/gpt-oss-20b', provider: 'groq', reason: 'cooling_down' },
      { model: 'gemini-3.5-flash-lite', provider: 'gemini', reason: 'breaker_open' },
    ]);
  });

  it('shadow entries are never candidates', () => {
    const policy = {
      ...PLATFORM,
      entries: [...PLATFORM.entries, entry(9, 'gemini', 'gemini-3.6-flash', 'shadow')],
    };
    expect(ids(plan({ policy }))).not.toContain('gemini-3.6-flash');
  });

  it('policy entries for unconfigured providers or wrong provider names are skipped', () => {
    const groqOnly = new ModelCatalog(MODEL_CATALOG, new Set(['groq'] as const));
    const p = plan({ catalog: groqOnly });
    expect(p.skipped).toContainEqual({ model: 'gemini-3.1-flash-lite', reason: 'not_in_catalog' });
    const bad = plan({
      policy: { ...PLATFORM, entries: [entry(0, 'gemini', 'openai/gpt-oss-20b')] },
    });
    expect(bad.skipped).toContainEqual({
      model: 'openai/gpt-oss-20b',
      provider: 'groq', // the catalog's provider; the policy wrongly said gemini
      reason: 'provider_mismatch',
    });
  });
});

describe('cross-provider guarantee', () => {
  it('a single-provider policy gets the best eligible model of another provider appended', () => {
    const policy: RoutingPolicy = {
      ...PLATFORM,
      entries: [entry(0, 'groq', 'openai/gpt-oss-20b')],
    };
    const p = plan({ policy });
    expect(p.crossProviderAdded).toBe(true);
    expect(ids(p)).toEqual(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']); // cheapest Gemini
  });

  it('also applies when health filtering leaves only one provider', () => {
    const p = plan({}, { 'gemini-3.1-flash-lite': 'open', 'gemini-3.5-flash-lite': 'open' });
    // only Groq left in the policy -> the best remaining eligible Gemini is added (3.6-flash)
    expect(p.candidates.some((c) => c.provider === 'gemini')).toBe(true);
    expect(ids(p).at(-1)).toBe('gemini-3.6-flash');
  });

  it('never mixes the mock provider with real providers', () => {
    const policy: RoutingPolicy = { ...PLATFORM, entries: [entry(0, 'mock', 'mock-fast')] };
    const p = plan({ policy });
    expect(ids(p)).toEqual(['mock-fast']);
    expect(p.crossProviderAdded).toBe(false);
  });
});

describe('pinned (X-Tomato-Fallback: off)', () => {
  it('serves only the requested model, never a fallback', () => {
    const p = plan({ pinned: true, request: req({ model: 'openai/gpt-oss-120b' }) });
    expect(ids(p)).toEqual(['openai/gpt-oss-120b']);
    expect(p.crossProviderAdded).toBe(false);
  });

  it('a pinned model that is unavailable yields no candidates (an error, not a substitute)', () => {
    const p = plan(
      { pinned: true, request: req({ model: 'openai/gpt-oss-120b' }) },
      { 'openai/gpt-oss-120b': 'open' },
    );
    expect(p.candidates).toEqual([]);
    expect(p.skipped).toEqual([
      { model: 'openai/gpt-oss-120b', provider: 'groq', reason: 'breaker_open' },
    ]);
  });
});

it('records a readable routing reason', () => {
  const p = plan({}, { 'openai/gpt-oss-20b': 'cooling_down' });
  expect(p.reason).toBe(
    'strategy=cheapest; requested=auto; order=gemini-3.1-flash-lite,gemini-3.5-flash-lite,qwen/qwen3.8-27b; skipped=openai/gpt-oss-20b(cooling_down)',
  );
});
