import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  MOCK_PLATFORM_POLICY,
  startTestGateway,
  TEST_TEAM_ID,
} from '../../test-support/test-gateway';

/**
 * Routing + failover through the real HTTP gateway and the real mock LLM
 * (§6). Platform policy here: mock-fast (primary) -> mock-quality (fallback).
 * The test team (TEST_TEAM_ID) also has a `refund-agent` route that uses mock-quality only.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;
let key: string;

beforeAll(async () => {
  gw = await startTestGateway({
    policies: [
      MOCK_PLATFORM_POLICY,
      {
        id: 'team-1-refund',
        teamId: TEST_TEAM_ID,
        route: 'refund-agent',
        strategy: 'quality',
        timeoutMs: 10_000,
        updatedAt: '2026-12-22T00:00:00.000Z',
        entries: [
          { position: 0, provider: 'mock', model: 'mock-quality', role: 'primary', weight: 100 },
        ],
      },
    ],
  });
  key = gw.keys.add();
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', firstTokenMs: 5, tokens: 5, modelScenarios: null });
  gw.resetResilience();
});

const messages = [{ role: 'user', content: 'hello' }];

function chat(body: Record<string, unknown>, headers: Record<string, string> = {}) {
  return fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ messages, ...body }),
  });
}

const routing = (res: Response) => ({
  provider: res.headers.get('x-tomato-provider'),
  model: res.headers.get('x-tomato-model'),
  fallback: res.headers.get('x-tomato-fallback'),
  attempts: res.headers.get('x-tomato-attempts'),
});

async function errorCode(res: Response) {
  return ((await res.json()) as { error: { code: string } }).error.code;
}

describe('model resolution', () => {
  it('"auto" routes by the platform policy', async () => {
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(200);
    expect(routing(res)).toEqual({
      provider: 'mock',
      model: 'mock-fast',
      fallback: 'false',
      attempts: 'mock/mock-fast=ok',
    });
    const body = (await res.json()) as { model: string };
    expect(body.model).toBe('mock-fast');
  });

  it('an unknown model routes by policy instead of failing', async () => {
    const res = await chat({ model: 'gpt-4o' });
    expect(res.status).toBe(200);
    expect(routing(res).model).toBe('mock-fast');
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({ requestedModel: 'gpt-4o', model: 'mock-fast', fallback: false });
  });

  it('an explicit catalog model is tried first, even if the policy lists it second', async () => {
    const res = await chat({ model: 'mock-quality' });
    expect(routing(res)).toMatchObject({ model: 'mock-quality', fallback: 'false' });
  });

  it('X-Tomato-Route selects the team route policy', async () => {
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Route': 'refund-agent' });
    expect(routing(res).model).toBe('mock-quality');
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({ policyId: 'team-1-refund', route: 'refund-agent' });
    expect(log.routingReason).toMatch(/^strategy=quality; requested=auto/);
  });

  it('an unknown route falls back to the team default, then the platform default', async () => {
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Route': 'no-such-route' });
    expect(res.status).toBe(200);
    expect(routing(res).model).toBe('mock-fast');
  });
});

describe('failover', () => {
  it('non-streaming: a failing primary falls back to the next model', async () => {
    gw.mock.configure({ modelScenarios: { 'mock-fast': 'error_503' } });
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(200);
    expect(routing(res)).toEqual({
      provider: 'mock',
      model: 'mock-quality',
      fallback: 'true',
      attempts: 'mock/mock-fast=server;mock/mock-fast=server;mock/mock-quality=ok',
    });
    expect(((await res.json()) as { model: string }).model).toBe('mock-quality');
  });

  it('streaming: falls back before the first byte, so the client sees one clean stream', async () => {
    gw.mock.configure({ modelScenarios: { 'mock-fast': 'error_500' } });
    const res = await chat({ model: 'auto', stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(routing(res)).toMatchObject({ model: 'mock-quality', fallback: 'true' });
    const text = await res.text();
    expect(text).toContain('"model":"mock-quality"');
    expect(text.trimEnd().endsWith('data: [DONE]')).toBe(true);
  });

  it('a 400 from the provider is returned at once, with no fallback', async () => {
    gw.mock.configure({ scenario: 'error_400' });
    const before = { ...gw.mock.stats.byModel };
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('provider_rejected_request');
    expect(res.headers.get('x-tomato-attempts')).toBe('mock/mock-fast=bad_request');
    expect((gw.mock.stats.byModel['mock-fast'] ?? 0) - (before['mock-fast'] ?? 0)).toBe(1);
    expect(gw.mock.stats.byModel['mock-quality'] ?? 0).toBe(before['mock-quality'] ?? 0);
  });

  it('X-Tomato-Fallback: off serves only the first choice (one retry), never a fallback', async () => {
    gw.mock.configure({ modelScenarios: { 'mock-fast': 'error_503' } });
    const before = gw.mock.stats.byModel['mock-quality'] ?? 0;
    const res = await chat({ model: 'mock-fast' }, { 'X-Tomato-Fallback': 'off' });
    expect(res.status).toBe(502);
    expect(res.headers.get('x-tomato-attempts')).toBe(
      'mock/mock-fast=server;mock/mock-fast=server',
    );
    expect(gw.mock.stats.byModel['mock-quality'] ?? 0).toBe(before);
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({ pinned: true, errorKind: 'all_providers_failed' });
  });

  it('after a 429 the model cools down and the next request skips it without calling it', async () => {
    gw.mock.configure({ modelScenarios: { 'mock-fast': 'error_429' } });
    const first = await chat({ model: 'auto' });
    expect(routing(first).attempts).toBe('mock/mock-fast=rate_limit;mock/mock-quality=ok');

    const callsBefore = gw.mock.stats.byModel['mock-fast'] ?? 0;
    const second = await chat({ model: 'auto' });
    expect(routing(second).attempts).toBe('mock/mock-quality=ok');
    expect(gw.mock.stats.byModel['mock-fast'] ?? 0).toBe(callsBefore);
    const log = await gw.finalLog(second.headers.get('x-tomato-request-id')!);
    expect(log.routingReason).toContain('mock-fast(cooling_down)');
  });

  it('a request no model can serve -> 400 no_capable_model', async () => {
    const res = await chat({ model: 'auto', max_tokens: 100_000 });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('no_capable_model');
  });

  it('successful attempts feed the latency stats with the right kind', async () => {
    await chat({ model: 'auto' });
    await (await chat({ model: 'auto', stream: true })).text();
    expect(gw.latencySamples.map((s) => [s.model, s.kind])).toEqual([
      ['mock-fast', 'total'],
      ['mock-fast', 'ttft'],
    ]);
  });
});

describe('X-Tomato-Chaos', () => {
  it('fail-provider=<name> fails that provider without calling it', async () => {
    const before = gw.mock.stats.requests;
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Chaos': 'fail-provider=mock' });
    expect(res.status).toBe(502);
    expect(await errorCode(res)).toBe('all_providers_failed');
    expect(res.headers.get('x-tomato-attempts')).toBe(
      'mock/mock-fast=chaos;mock/mock-quality=chaos',
    );
    expect(gw.mock.stats.requests).toBe(before);
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({ chaos: ['mock'] });
  });

  it('chaos does not touch the breaker: the next normal request is served by the primary', async () => {
    for (let i = 0; i < 6; i++)
      await chat({ model: 'auto' }, { 'X-Tomato-Chaos': 'fail-provider=mock' });
    const res = await chat({ model: 'auto' });
    expect(routing(res)).toMatchObject({ model: 'mock-fast', attempts: 'mock/mock-fast=ok' });
  });

  it('unknown provider names are ignored and recorded, never an error', async () => {
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Chaos': 'fail-provider=openai' });
    expect(res.status).toBe(200);
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({ chaosIgnored: ['openai'] });
    expect(log.chaos).toBeUndefined();
  });
});

describe('header validation', () => {
  it('a malformed X-Tomato-Route -> 400 invalid_header', async () => {
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Route': 'bad route!' });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'invalid_header', param: 'X-Tomato-Route' },
    });
  });

  it('X-Tomato-Fallback must be on or off', async () => {
    const res = await chat({ model: 'auto' }, { 'X-Tomato-Fallback': 'maybe' });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('invalid_header');
  });
});

describe('provider capacity: 429 only when every candidate is rate limited (§6.3)', () => {
  const body = async (res: Response) =>
    ((await res.json()) as { error: { code: string; message: string } }).error;

  it('all 429 -> 429 providers_rate_limited, Retry-After, and the reasons in the trace', async () => {
    gw.mock.configure({ scenario: 'error_429' }); // the mock sends Retry-After: 2
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('2');
    const error = await body(res);
    expect(error.code).toBe('providers_rate_limited');
    expect(error.message).toMatch(/not your team's rate limit or budget/);
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({
      errorKind: 'providers_rate_limited',
      providersRateLimited: { retryAfterMs: 2000, waitSource: 'provider' },
    });
    expect(log.attempts).toMatchObject([
      {
        provider: 'mock',
        model: 'mock-fast',
        outcome: 'rate_limit',
        status: 429,
        retryAfterMs: 2000,
      },
      {
        provider: 'mock',
        model: 'mock-quality',
        outcome: 'rate_limit',
        status: 429,
        retryAfterMs: 2000,
      },
    ]);
  });

  it('streaming: all 429 -> the same JSON 429 (nothing was streamed yet)', async () => {
    gw.mock.configure({ scenario: 'error_429' });
    const res = await chat({ model: 'auto', stream: true });
    expect(res.status).toBe(429);
    expect(res.headers.get('content-type')).toMatch(/^application\/json/);
    expect((await body(res)).code).toBe('providers_rate_limited');
  });

  it('mixed 429 and 503 -> 502 all_providers_failed, each failure reason in the trace', async () => {
    gw.mock.configure({
      modelScenarios: { 'mock-fast': 'error_429', 'mock-quality': 'error_503' },
    });
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(502);
    expect(res.headers.get('retry-after')).toBeNull();
    expect((await body(res)).code).toBe('all_providers_failed');
    expect(res.headers.get('x-tomato-attempts')).toBe(
      'mock/mock-fast=rate_limit;mock/mock-quality=server;mock/mock-quality=server',
    );
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect((log.attempts as Array<{ status: number }>).map((a) => a.status)).toEqual([
      429, 503, 503,
    ]);
  });

  it('no Retry-After from the provider -> the configured default (5 s)', async () => {
    gw.mock.configure({ scenario: 'error_429_no_retry_after' });
    const res = await chat({ model: 'auto' });
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toBe('5');
    const log = await gw.finalLog(res.headers.get('x-tomato-request-id')!);
    expect(log.providersRateLimited).toEqual({ retryAfterMs: 5000, waitSource: 'default' });
  });

  it('pinned: the pinned model 429s -> 429; while it cools down, 429 again without calling it', async () => {
    gw.mock.configure({ modelScenarios: { 'mock-fast': 'error_429' } });
    const pinned = { 'X-Tomato-Fallback': 'off' };
    const before = { ...gw.mock.stats.byModel };

    const first = await chat({ model: 'mock-fast' }, pinned);
    expect(first.status).toBe(429);
    expect(first.headers.get('retry-after')).toBe('2');
    expect(first.headers.get('x-tomato-attempts')).toBe('mock/mock-fast=rate_limit');

    const second = await chat({ model: 'mock-fast' }, pinned);
    expect(second.status).toBe(429);
    expect(second.headers.get('retry-after')).toBe('2'); // ~1.99 s left, rounded up
    const log = await gw.finalLog(second.headers.get('x-tomato-request-id')!);
    expect(log).toMatchObject({
      pinned: true,
      skipped: [{ model: 'mock-fast', provider: 'mock', reason: 'cooling_down' }],
      providersRateLimited: { waitSource: 'cooldown' },
    });
    // One upstream call in total (the first request); none for mock-quality.
    expect((gw.mock.stats.byModel['mock-fast'] ?? 0) - (before['mock-fast'] ?? 0)).toBe(1);
    expect(gw.mock.stats.byModel['mock-quality'] ?? 0).toBe(before['mock-quality'] ?? 0);
  });
});
