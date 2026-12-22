import {
  MODEL_CATALOG,
  ProviderError,
  UpstreamAbortedError,
  type CallContext,
  type ModelSpec,
} from '@tomato/providers';
import { describe, expect, it, vi } from 'vitest';
import { BudgetExceededError } from '../billing/budget-errors';
import type { RoutePlan } from '../routing/router';
import { InMemoryHealthStore, modelKey } from './breaker-store';
import { NO_CHAOS, type ChaosSpec } from './chaos';
import {
  AllProvidersFailedError,
  FailoverExecutor,
  NoCapableModelError,
  ProvidersRateLimitedError,
  type FailoverInput,
} from './failover';
import { RetryBudget } from './retry-budget';

const spec = (id: string): ModelSpec => {
  const found = MODEL_CATALOG.find((m) => m.id === id);
  if (!found) throw new Error(`no ${id} in catalog`);
  return found;
};
const GROQ_20B = spec('openai/gpt-oss-20b');
const GROQ_120B = spec('openai/gpt-oss-120b');
const GEMINI_LITE = spec('gemini-3.1-flash-lite');

const plan = (candidates: ModelSpec[], skipped: RoutePlan['skipped'] = []): RoutePlan => ({
  requestedModel: 'auto',
  resolution: 'auto',
  strategy: 'cheapest',
  candidates,
  skipped,
  crossProviderAdded: false,
  reason: 'test',
});

const err = (
  provider: ModelSpec,
  kind: ProviderError['kind'],
  extra: { status?: number; retryAfterMs?: number } = {},
) => new ProviderError(`${kind}`, { provider: provider.provider, kind, ...extra });

function setup(over: { rateLimitDefaultWaitMs?: number; now?: () => number } = {}) {
  const { now, ...executorOver } = over;
  const health = new InMemoryHealthStore(now);
  const retryBudget = new RetryBudget();
  const sleep = vi.fn(async () => undefined);
  const recordLatency = vi.fn();
  const executor = new FailoverExecutor({
    health,
    retryBudget,
    modelsOfProvider: (p) => MODEL_CATALOG.filter((m) => m.provider === p),
    recordLatency,
    sleep,
    random: () => 0.5,
    ...executorOver,
  });
  const call: CallContext = {
    signal: new AbortController().signal,
    teamId: 't',
    requestId: 'r',
    completionId: 'c',
    created: 0,
  };
  const input = (p: RoutePlan, over: Partial<FailoverInput> = {}): FailoverInput => ({
    plan: p,
    status: new Map(),
    chaos: NO_CHAOS,
    call,
    deadlineMs: 5_000,
    latencyKind: 'total',
    ...over,
  });
  return { health, retryBudget, sleep, recordLatency, executor, input };
}

/** An attempt function that plays a script of outcomes per model. */
function scripted(script: Record<string, Array<ProviderError | 'ok'>>) {
  const calls: string[] = [];
  const fn = async (s: ModelSpec) => {
    calls.push(s.id);
    const next = script[s.id]?.shift() ?? 'ok';
    if (next !== 'ok') throw next;
    return `answer from ${s.id}`;
  };
  return { fn, calls };
}

describe('FailoverExecutor', () => {
  it('serves from the first candidate when it works', async () => {
    const { executor, input, recordLatency } = setup();
    const { fn, calls } = scripted({});
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(result.value).toBe('answer from openai/gpt-oss-20b');
    expect(result.fallbackUsed).toBe(false);
    expect(calls).toEqual(['openai/gpt-oss-20b']);
    expect(recordLatency).toHaveBeenCalledOnce();
  });

  it('retries a 5xx once on the same model, then falls back', async () => {
    const { executor, input, sleep, health } = setup();
    const { fn, calls } = scripted({
      'openai/gpt-oss-20b': [
        err(GROQ_20B, 'server', { status: 503 }),
        err(GROQ_20B, 'server', { status: 503 }),
      ],
    });
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
    expect(result.fallbackUsed).toBe(true);
    expect(result.attempts.map((a) => [a.model, a.outcome, a.retry])).toEqual([
      ['openai/gpt-oss-20b', 'server', false],
      ['openai/gpt-oss-20b', 'server', true],
      ['gemini-3.1-flash-lite', 'ok', false],
    ]);
    expect(sleep).toHaveBeenCalledWith(200, expect.anything()); // 100 + 0.5 * 200
    // Both failures reached the breaker: 3 more consecutive ones open it (rule: 5).
    const key = modelKey('groq', 'openai/gpt-oss-20b');
    for (let i = 0; i < 3; i++) await health.record(key, false);
    expect((await health.snapshot([key])).get(key)?.state).toBe('open');
  });

  it('a retry that succeeds is served by the same model, without fallback', async () => {
    const { executor, input } = setup();
    const { fn } = scripted({ 'openai/gpt-oss-20b': [err(GROQ_20B, 'timeout')] });
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(result.spec.id).toBe('openai/gpt-oss-20b');
    expect(result.fallbackUsed).toBe(false);
    expect(result.attempts).toHaveLength(2);
  });

  it('does not retry when the retry budget is spent', async () => {
    const { executor, input, retryBudget } = setup();
    while (retryBudget.tryRetry('groq')) {
      /* spend the floor */
    }
    const { fn, calls } = scripted({ 'openai/gpt-oss-20b': [err(GROQ_20B, 'server')] });
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
  });

  it('returns a 400 at once and tries nothing else', async () => {
    const { executor, input } = setup();
    const bad = err(GROQ_20B, 'bad_request', { status: 400 });
    const { fn, calls } = scripted({ 'openai/gpt-oss-20b': [bad] });
    await expect(executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn)).rejects.toBe(bad);
    expect(calls).toEqual(['openai/gpt-oss-20b']);
  });

  it('after a context-length error only tries models with a bigger window', async () => {
    const { executor, input } = setup();
    const small = { ...GEMINI_LITE, id: 'small', contextWindow: 1_000 };
    const same = { ...GEMINI_LITE, id: 'same', contextWindow: 1_000 };
    const big = { ...GEMINI_LITE, id: 'big', contextWindow: 2_000 };
    const { fn, calls } = scripted({
      small: [err(GEMINI_LITE, 'context_length', { status: 400 })],
    });
    const result = await executor.run(input(plan([small, same, big])), fn);
    expect(calls).toEqual(['small', 'big']);
    expect(result.spec.id).toBe('big');
  });

  it('context-length on every model surfaces the 400, not a 502', async () => {
    const { executor, input } = setup();
    const ctx = err(GEMINI_LITE, 'context_length', { status: 400 });
    const { fn } = scripted({ 'gemini-3.1-flash-lite': [ctx] });
    await expect(executor.run(input(plan([GEMINI_LITE])), fn)).rejects.toBe(ctx);
  });

  it('429: sets a cooldown from Retry-After and moves on', async () => {
    const { executor, input, health } = setup();
    const { fn, calls } = scripted({
      'openai/gpt-oss-20b': [err(GROQ_20B, 'rate_limit', { status: 429, retryAfterMs: 20_000 })],
    });
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
    const snap = await health.snapshot([modelKey('groq', 'openai/gpt-oss-20b')]);
    expect(snap.get(modelKey('groq', 'openai/gpt-oss-20b'))).toMatchObject({
      state: 'closed',
      coolingDown: true,
    });
  });

  it('429 with a short Retry-After retries the same model once', async () => {
    const { executor, input, sleep } = setup();
    const { fn, calls } = scripted({
      'openai/gpt-oss-20b': [err(GROQ_20B, 'rate_limit', { status: 429, retryAfterMs: 500 })],
    });
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-20b']);
    expect(result.spec.id).toBe('openai/gpt-oss-20b');
    expect(sleep).toHaveBeenCalledWith(500, expect.anything());
  });

  it('auth failure force-opens every model of that provider', async () => {
    const { executor, input, health } = setup();
    const { fn } = scripted({ 'openai/gpt-oss-20b': [err(GROQ_20B, 'auth', { status: 401 })] });
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn);
    await vi.waitFor(async () => {
      const snap = await health.snapshot([
        modelKey('groq', 'openai/gpt-oss-120b'),
        modelKey('gemini', 'gemini-3.1-flash-lite'),
      ]);
      expect(snap.get(modelKey('groq', 'openai/gpt-oss-120b'))?.state).toBe('open');
      expect(snap.get(modelKey('gemini', 'gemini-3.1-flash-lite'))?.state).toBe('closed');
    });
  });

  it('chaos fails the provider without a network call, retry, or breaker change', async () => {
    const { executor, input, health, retryBudget } = setup();
    const chaos: ChaosSpec = { failProviders: new Set(['groq']), ignored: [] };
    const { fn, calls } = scripted({});
    const result = await executor.run(
      input(plan([GROQ_20B, GROQ_120B, GEMINI_LITE]), { chaos }),
      fn,
    );
    expect(calls).toEqual(['gemini-3.1-flash-lite']);
    expect(result.attempts.map((a) => a.outcome)).toEqual(['chaos', 'chaos', 'ok']);
    const snap = await health.snapshot([modelKey('groq', 'openai/gpt-oss-20b')]);
    expect(snap.get(modelKey('groq', 'openai/gpt-oss-20b'))).toMatchObject({
      state: 'closed',
      coolingDown: false,
    });
    // No groq request was counted, so groq's retry budget is the untouched floor.
    let retries = 0;
    while (retryBudget.tryRetry('groq')) retries++;
    expect(retries).toBe(5);
  });

  it('chaos on every candidate gives AllProvidersFailedError with the chain', async () => {
    const { executor, input } = setup();
    const chaos: ChaosSpec = { failProviders: new Set(['groq', 'gemini']), ignored: [] };
    const { fn } = scripted({});
    const failure = await executor
      .run(input(plan([GROQ_20B, GEMINI_LITE]), { chaos }), fn)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AllProvidersFailedError);
    expect((failure as AllProvidersFailedError).attempts.map((a) => a.outcome)).toEqual([
      'chaos',
      'chaos',
    ]);
  });

  it('a HALF-OPEN model is only tried by the request that wins the probe', async () => {
    const { executor, input, health } = setup();
    const key = modelKey('groq', 'openai/gpt-oss-20b');
    await health.tryAcquireProbe(key, 10_000); // someone else is probing
    const status = new Map([[key, { state: 'half_open' as const, coolingDown: false }]]);
    const { fn, calls } = scripted({});
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { status }), fn);
    expect(calls).toEqual(['gemini-3.1-flash-lite']);
    expect(result.attempts[0]?.outcome).toBe('probe_busy');
  });

  it('a HALF-OPEN probe that fails is not retried', async () => {
    const { executor, input } = setup();
    const status = new Map([
      [modelKey('groq', 'openai/gpt-oss-20b'), { state: 'half_open' as const, coolingDown: false }],
    ]);
    const { fn, calls } = scripted({ 'openai/gpt-oss-20b': [err(GROQ_20B, 'server')] });
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { status }), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
  });

  it('the deadline covers all attempts', async () => {
    const { executor, input } = setup();
    const hang = (_: ModelSpec, call: CallContext) =>
      new Promise<string>((_, reject) => {
        call.signal.addEventListener('abort', () => reject(new UpstreamAbortedError()));
      });
    const failure = await executor
      .run(input(plan([GROQ_20B, GEMINI_LITE]), { deadlineMs: 30 }), hang)
      .catch((e: unknown) => e);
    expect(failure).toBeInstanceOf(AllProvidersFailedError);
    expect((failure as AllProvidersFailedError).deadlineExceeded).toBe(true);
    expect((failure as AllProvidersFailedError).attempts.map((a) => a.outcome)).toEqual([
      'deadline',
    ]);
  });

  it('a client disconnect is passed through, not turned into a 502', async () => {
    const { executor, input } = setup();
    const client = new AbortController();
    const call = { ...input(plan([])).call, signal: client.signal };
    const hang = (_: ModelSpec, c: CallContext) =>
      new Promise<string>((_, reject) => {
        c.signal.addEventListener('abort', () => reject(new UpstreamAbortedError()));
      });
    const running = executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { call }), hang);
    client.abort();
    await expect(running).rejects.toBeInstanceOf(UpstreamAbortedError);
  });

  it('no candidates because of request features → NoCapableModelError', async () => {
    const { executor, input } = setup();
    const p = plan([], [{ model: 'gemini-3.1-flash-lite', reason: 'no_json_schema' }]);
    await expect(executor.run(input(p), scripted({}).fn)).rejects.toBeInstanceOf(
      NoCapableModelError,
    );
  });

  it('no candidates because breakers are open → AllProvidersFailedError', async () => {
    const { executor, input } = setup();
    const p = plan([], [{ model: 'gemini-3.1-flash-lite', reason: 'breaker_open' }]);
    await expect(executor.run(input(p), scripted({}).fn)).rejects.toBeInstanceOf(
      AllProvidersFailedError,
    );
  });
});

describe('all candidates rate limited -> 429, anything else -> 502 (§6.3)', () => {
  const r429 = (m: ModelSpec, retryAfterMs?: number) =>
    err(m, 'rate_limit', { status: 429, ...(retryAfterMs !== undefined && { retryAfterMs }) });
  const failure = (p: Promise<unknown>) => p.catch((e: unknown) => e);

  it('every attempt 429 -> ProvidersRateLimitedError with the shortest Retry-After', async () => {
    const { executor, input } = setup();
    const { fn } = scripted({
      'openai/gpt-oss-20b': [r429(GROQ_20B, 20_000)],
      'gemini-3.1-flash-lite': [r429(GEMINI_LITE, 7_000)],
    });
    const e = await failure(executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn));
    expect(e).toBeInstanceOf(ProvidersRateLimitedError);
    expect(e).toMatchObject({ retryAfterMs: 7_000, waitSource: 'provider' });
    expect((e as ProvidersRateLimitedError).attempts.map((a) => [a.outcome, a.status])).toEqual([
      ['rate_limit', 429],
      ['rate_limit', 429],
    ]);
  });

  it('one 503 among the 429s keeps the 502', async () => {
    const { executor, input } = setup();
    const { fn } = scripted({
      'openai/gpt-oss-20b': [r429(GROQ_20B, 2_000)],
      'gemini-3.1-flash-lite': [
        err(GEMINI_LITE, 'server', { status: 503 }),
        err(GEMINI_LITE, 'server', { status: 503 }),
      ],
    });
    const e = await failure(executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn));
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });

  it('a 503 then a 429 on the same model (its retry) still counts as a 5xx: 502', async () => {
    const { executor, input } = setup();
    const { fn } = scripted({
      'gemini-3.1-flash-lite': [
        err(GEMINI_LITE, 'server', { status: 503 }),
        r429(GEMINI_LITE, 2_000),
      ],
    });
    const e = await failure(executor.run(input(plan([GEMINI_LITE])), fn));
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });

  it('timeout and network errors in the mix keep the 502', async () => {
    for (const kind of ['timeout', 'network'] as const) {
      const { executor, input } = setup();
      const { fn } = scripted({
        'openai/gpt-oss-20b': [r429(GROQ_20B, 2_000)],
        'gemini-3.1-flash-lite': [err(GEMINI_LITE, kind), err(GEMINI_LITE, kind)],
      });
      const e = await failure(executor.run(input(plan([GROQ_20B, GEMINI_LITE])), fn));
      expect(e).toBeInstanceOf(AllProvidersFailedError);
    }
  });

  it('chaos in the mix keeps the 502 (it stands for a 503)', async () => {
    const { executor, input } = setup();
    const chaos: ChaosSpec = { failProviders: new Set(['gemini']), ignored: [] };
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B, 2_000)] });
    const e = await failure(executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { chaos }), fn));
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });

  it('a model skipped for its 429 cooldown counts as rate limited; its time left is a candidate wait', async () => {
    const { executor, input } = setup();
    const status = new Map([
      [
        modelKey('gemini', 'gemini-3.1-flash-lite'),
        { state: 'closed' as const, coolingDown: true, cooldownRemainingMs: 1_200 },
      ],
    ]);
    const p = plan(
      [GROQ_20B],
      [{ model: 'gemini-3.1-flash-lite', provider: 'gemini', reason: 'cooling_down' }],
    );
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B, 9_000)] });
    const e = await failure(executor.run(input(p, { status }), fn));
    expect(e).toMatchObject({ retryAfterMs: 1_200, waitSource: 'cooldown' });
  });

  it('a model skipped for an OPEN breaker keeps the 502', async () => {
    const { executor, input } = setup();
    const p = plan(
      [GROQ_20B],
      [{ model: 'gemini-3.1-flash-lite', provider: 'gemini', reason: 'breaker_open' }],
    );
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B, 2_000)] });
    const e = await failure(executor.run(input(p), fn));
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });

  it('capability and config skips are not candidates and do not block the 429', async () => {
    const { executor, input } = setup();
    const p = plan(
      [GROQ_20B],
      [
        { model: 'qwen/qwen3.8-27b', provider: 'groq', reason: 'no_json_schema' },
        { model: 'gemini-3.1-flash-lite', provider: 'groq', reason: 'provider_mismatch' },
        { model: 'not-a-model', reason: 'not_in_catalog' },
      ],
    );
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B, 3_000)] });
    const e = await failure(executor.run(input(p), fn));
    expect(e).toMatchObject({ retryAfterMs: 3_000 });
  });

  it('no wait time from anyone -> the configured default', async () => {
    const { executor, input } = setup({ rateLimitDefaultWaitMs: 3_000 });
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B)] });
    const e = await failure(executor.run(input(plan([GROQ_20B])), fn));
    expect(e).toMatchObject({ retryAfterMs: 3_000, waitSource: 'default' });
  });

  it('the default is also the cooldown when a 429 has no Retry-After', async () => {
    // A frozen clock: with the real one, any millisecond between setting the
    // cooldown and reading it makes 3000 read as 2999 (flaky on slow CI runners).
    const { executor, input, health } = setup({
      rateLimitDefaultWaitMs: 3_000,
      now: () => 1_000_000,
    });
    const { fn } = scripted({ 'openai/gpt-oss-20b': [r429(GROQ_20B)] });
    await failure(executor.run(input(plan([GROQ_20B])), fn));
    const key = modelKey('groq', 'openai/gpt-oss-20b');
    await vi.waitFor(async () => {
      expect((await health.snapshot([key])).get(key)?.cooldownRemainingMs).toBe(3_000);
    });
  });

  it('a short Retry-After that is retried and 429s again uses the latest wait', async () => {
    const { executor, input } = setup();
    const { fn, calls } = scripted({
      'openai/gpt-oss-20b': [r429(GROQ_20B, 500), r429(GROQ_20B, 4_000)],
    });
    const e = await failure(executor.run(input(plan([GROQ_20B])), fn));
    expect(calls).toHaveLength(2);
    expect(e).toMatchObject({ retryAfterMs: 4_000, waitSource: 'provider' });
  });

  it('pinned: the only candidate is cooling down -> 429 without calling it', async () => {
    const { executor, input } = setup();
    const status = new Map([
      [
        modelKey('groq', 'openai/gpt-oss-20b'),
        { state: 'closed' as const, coolingDown: true, cooldownRemainingMs: 1_500 },
      ],
    ]);
    const p = plan([], [{ model: 'openai/gpt-oss-20b', provider: 'groq', reason: 'cooling_down' }]);
    const { fn, calls } = scripted({});
    const e = await failure(executor.run(input(p, { status }), fn));
    expect(calls).toEqual([]);
    expect(e).toMatchObject({ retryAfterMs: 1_500, waitSource: 'cooldown' });
  });

  it('no candidate and no rate-limit evidence (e.g. all breakers open) -> 502', async () => {
    const { executor, input } = setup();
    const p = plan([], [{ model: 'openai/gpt-oss-20b', provider: 'groq', reason: 'breaker_open' }]);
    const e = await failure(executor.run(input(p), scripted({}).fn));
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });
});

describe('budget reservation per attempt (§7.2)', () => {
  /** A reserve hook that refuses the listed models and records every call. */
  const reserving = (refuse: string[]) => {
    const reserved: string[] = [];
    const reserve = async (s: ModelSpec) => {
      reserved.push(s.id);
      return !refuse.includes(s.id);
    };
    return { reserve, reserved };
  };

  it('a candidate the team cannot afford is skipped without a call; the next one serves', async () => {
    const { executor, input, retryBudget } = setup();
    const { reserve, reserved } = reserving(['openai/gpt-oss-20b']);
    const { fn, calls } = scripted({});
    const result = await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve }), fn);
    expect(reserved).toEqual(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
    expect(calls).toEqual(['gemini-3.1-flash-lite']);
    expect(result.attempts.map((a) => [a.model, a.outcome])).toEqual([
      ['openai/gpt-oss-20b', 'budget'],
      ['gemini-3.1-flash-lite', 'ok'],
    ]);
    // Not a provider request: groq's retry budget is the untouched floor.
    let retries = 0;
    while (retryBudget.tryRetry('groq')) retries++;
    expect(retries).toBe(5);
  });

  it('every candidate refused -> BudgetExceededError (429 budget_exceeded)', async () => {
    const { executor, input } = setup();
    const { reserve } = reserving(['openai/gpt-oss-20b', 'gemini-3.1-flash-lite']);
    const e = await executor
      .run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve }), scripted({}).fn)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(BudgetExceededError);
    expect((e as BudgetExceededError).attempts.map((a) => a.outcome)).toEqual(['budget', 'budget']);
  });

  it('a refusal mixed with a provider failure stays a 502', async () => {
    const { executor, input } = setup();
    const { reserve } = reserving(['gemini-3.1-flash-lite']);
    const unavailable = () => err(GROQ_20B, 'server', { status: 503 });
    // Twice: a 503 is retried once on the same model before moving on.
    const { fn } = scripted({ 'openai/gpt-oss-20b': [unavailable(), unavailable()] });
    const e = await executor
      .run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve }), fn)
      .catch((x: unknown) => x);
    expect(e).toBeInstanceOf(AllProvidersFailedError);
  });

  it('a chaos-failed candidate reserves nothing', async () => {
    const { executor, input } = setup();
    const { reserve, reserved } = reserving([]);
    const chaos: ChaosSpec = { failProviders: new Set(['groq']), ignored: [] };
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve, chaos }), scripted({}).fn);
    expect(reserved).toEqual(['gemini-3.1-flash-lite']);
  });

  it('a refused HALF-OPEN candidate does not take the probe slot', async () => {
    const { executor, input, health } = setup();
    const key = modelKey('groq', 'openai/gpt-oss-20b');
    const status = new Map([[key, { state: 'half_open' as const, coolingDown: false }]]);
    const { reserve } = reserving(['openai/gpt-oss-20b']);
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve, status }), scripted({}).fn);
    expect(await health.tryAcquireProbe(key, 10_000)).toBe(true); // still free
  });

  it('a retry on the same model keeps its reservation (reserved once)', async () => {
    const { executor, input } = setup();
    const { reserve, reserved } = reserving([]);
    const { fn, calls } = scripted({
      'openai/gpt-oss-20b': [err(GROQ_20B, 'rate_limit', { status: 429, retryAfterMs: 500 })],
    });
    await executor.run(input(plan([GROQ_20B, GEMINI_LITE]), { reserve }), fn);
    expect(calls).toEqual(['openai/gpt-oss-20b', 'openai/gpt-oss-20b']);
    expect(reserved).toEqual(['openai/gpt-oss-20b']);
  });
});
