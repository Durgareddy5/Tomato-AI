import { encodeTraceEvent, parseTraceEvent, type TraceEvent } from '@tomato/core';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { TeamBudgets } from '../billing/budget-limits';
import type { BillingOutcome } from '../billing/billing-session';
import { startTestGateway } from '../test-support/test-gateway';

/**
 * §10.1 over real HTTP: every exit path of POST /v1/chat/completions
 * produces EXACTLY ONE trace, valid for the trace worker, with the right
 * status. Otherwise the error rate would look better than it is.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;

beforeAll(async () => {
  gw = await startTestGateway({
    priceOverrides: { 'mock-fast': { inputPer1M: '0.17', outputPer1M: '0.36' } },
  });
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', firstTokenMs: 5, tokens: 12, modelScenarios: null });
  gw.resetResilience();
  gw.budgetSwitch.down = false;
});

const monthly = (rupees: number): TeamBudgets => ({
  daily: null,
  monthly: { limitMicroInr: BigInt(Math.round(rupees * 1e6)), limitTokens: null, warnPct: 80 },
});
const teamKey = (over: Parameters<typeof gw.keys.add>[0] = {}) =>
  gw.keys.add({ teamId: randomUUID(), ...over });
const chatBody = (over: Record<string, unknown> = {}) => ({
  model: 'auto',
  messages: [{ role: 'user', content: 'Say hello.' }],
  ...over,
});

/** Sends a request, reads the whole response, returns its one trace. */
async function traced(
  body: string | Record<string, unknown>,
  headers: Record<string, string> = {},
  path = '/v1/chat/completions',
) {
  const res = await fetch(`${gw.baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  await res.text();
  const id = res.headers.get('x-tomato-request-id')!;
  const trace = await gw.traceOf(id);
  return { res, id, trace };
}

/** Exactly one trace for the request, and it survives the worker's own parse. */
async function expectExactlyOne(id: string, trace: TraceEvent) {
  await new Promise((r) => setTimeout(r, 50)); // a duplicate would have arrived by now
  expect(gw.traces.filter((e) => e.requestId === id)).toHaveLength(1);
  expect(parseTraceEvent(encodeTraceEvent(trace))).toEqual(trace);
}

const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

describe('one trace on every exit path (§10.1)', () => {
  it('success, non-streaming: routing, the charged usage and the latency split', async () => {
    const key = teamKey({ budgets: monthly(5) });
    const { res, id, trace } = await traced(chatBody(), bearer(key));
    expect(res.status).toBe(200);
    expect(trace).toMatchObject({
      status: 'success',
      httpStatus: 200,
      stream: false,
      requestedModel: 'auto',
      provider: 'mock',
      model: 'mock-fast',
      fallback: false,
      maxTokens: 4096,
      maxTokensSource: 'default',
      finishReason: 'stop',
    });
    expect(trace.attempts).toEqual([
      expect.objectContaining({
        provider: 'mock',
        model: 'mock-fast',
        outcome: 'ok',
        retry: false,
      }),
    ]);
    // The trace's usage is the charge, exactly as the ledger records it.
    const billing = (await gw.finalLog(id)).billing as BillingOutcome;
    expect(trace.usage).toEqual({
      promptTokens: billing.promptTokens,
      cachedTokens: 0,
      completionTokens: billing.completionTokens,
      reasoningTokens: 0,
      costInr: billing.costInr,
      estimated: false,
    });
    expect(trace.providerMs).toBeGreaterThan(0);
    expect(trace.latencyMs).toBeGreaterThanOrEqual(trace.providerMs!);
    expect(Object.keys(trace.timings)).toEqual(
      expect.arrayContaining(['auth', 'admit', 'routing', 'provider', 'overhead']),
    );
    await expectExactlyOne(id, trace);
  });

  it('success, streaming: TTFT and overhead to the first byte', async () => {
    const { id, trace } = await traced(chatBody({ stream: true }), bearer(teamKey()));
    expect(trace).toMatchObject({ status: 'success', httpStatus: 200, stream: true });
    expect(trace.ttftMs).toBeGreaterThan(0);
    expect(trace.ttftMs).toBeLessThanOrEqual(trace.latencyMs);
    expect(trace.overheadMs).toBeDefined();
    await expectExactlyOne(id, trace);
  });

  it('malformed JSON (fails in the body parser, before auth): client_error, no team', async () => {
    const { res, id, trace } = await traced('{"model": ', bearer(teamKey()));
    expect(res.status).toBe(400);
    expect(trace).toMatchObject({
      status: 'client_error',
      httpStatus: 400,
      errorCode: 'invalid_json',
    });
    expect(trace.teamId).toBeUndefined();
    await expectExactlyOne(id, trace);
  });

  it('validation error: client_error, with the team', async () => {
    const key = teamKey();
    const { res, id, trace } = await traced({ model: 'auto' }, bearer(key));
    expect(res.status).toBe(400);
    expect(trace).toMatchObject({ status: 'client_error', httpStatus: 400 });
    expect(trace.teamId).toBeDefined();
    await expectExactlyOne(id, trace);
  });

  it('401 with a well-formed key: only its public prefix, never the key', async () => {
    const wrongKey = `tk_live_${'A'.repeat(43)}`;
    const { res, id, trace } = await traced(chatBody(), bearer(wrongKey));
    expect(res.status).toBe(401);
    expect(trace).toMatchObject({
      status: 'auth_error',
      httpStatus: 401,
      errorCode: 'invalid_api_key',
      keyPrefix: 'tk_live_AAAAAA',
    });
    expect(trace.teamId).toBeUndefined();
    expect(JSON.stringify(trace)).not.toContain(wrongKey);
    await expectExactlyOne(id, trace);
  });

  it('401 with something that is not a Tomato key (another secret pasted by mistake): nothing of it recorded', async () => {
    const otherSecret = 'sk-proj-abcdefghijklmnopqrstuvwxyz0123456789';
    const { id, trace } = await traced(chatBody(), bearer(otherSecret));
    expect(trace.status).toBe('auth_error');
    expect(trace.keyPrefix).toBeUndefined();
    expect(JSON.stringify(trace)).not.toContain('sk-proj');
    await expectExactlyOne(id, trace);
  });

  it('403 suspended team: auth_error', async () => {
    const { res, id, trace } = await traced(
      chatBody(),
      bearer(teamKey({ teamStatus: 'suspended' })),
    );
    expect(res.status).toBe(403);
    expect(trace).toMatchObject({ status: 'auth_error', httpStatus: 403, errorCode: 'forbidden' });
    await expectExactlyOne(id, trace);
  });

  it('429 over the key RPM: rate_limited', async () => {
    const key = teamKey({ rpm: 1 });
    await traced(chatBody(), bearer(key));
    const { res, id, trace } = await traced(chatBody(), bearer(key));
    expect(res.status).toBe(429);
    expect(trace).toMatchObject({ status: 'rate_limited', errorCode: 'rate_limit_exceeded' });
    expect(trace.attempts).toEqual([]);
    await expectExactlyOne(id, trace);
  });

  it('429 budget used up: budget_exceeded, no provider attempt, skipped for budget', async () => {
    const { res, id, trace } = await traced(chatBody(), bearer(teamKey({ budgets: monthly(0) })));
    expect(res.status).toBe(429);
    expect(trace).toMatchObject({ status: 'budget_exceeded', errorCode: 'budget_exceeded' });
    expect(trace.attempts).toEqual([]);
    expect(trace.skipped.map((s) => s.reason)).toEqual(['budget', 'budget']);
    await expectExactlyOne(id, trace);
  });

  it('503 Redis down for a team with a budget: budget_unavailable', async () => {
    gw.budgetSwitch.down = true;
    const { res, id, trace } = await traced(chatBody(), bearer(teamKey({ budgets: monthly(5) })));
    expect(res.status).toBe(503);
    expect(trace).toMatchObject({ status: 'budget_unavailable', errorCode: 'budget_unavailable' });
    await expectExactlyOne(id, trace);
  });

  it('502 every provider failed: provider_failed, with every attempt', async () => {
    gw.mock.configure({ scenario: 'error_500' });
    const { res, id, trace } = await traced(chatBody(), bearer(teamKey()));
    expect(res.status).toBe(502);
    expect(trace).toMatchObject({ status: 'provider_failed', httpStatus: 502 });
    expect(trace.provider).toBeUndefined();
    expect(trace.attempts.length).toBeGreaterThanOrEqual(2);
    expect(trace.attempts.every((a) => a.outcome === 'server' && a.status === 500)).toBe(true);
    await expectExactlyOne(id, trace);
  });

  it('429 every provider at capacity: providers_rate_limited, with the provider Retry-After', async () => {
    gw.mock.configure({ scenario: 'error_429' });
    const { res, id, trace } = await traced(chatBody(), bearer(teamKey()));
    expect(res.status).toBe(429);
    expect(trace).toMatchObject({
      status: 'providers_rate_limited',
      errorCode: 'providers_rate_limited',
    });
    expect(trace.attempts[0]).toMatchObject({
      outcome: 'rate_limit',
      status: 429,
      retryAfterMs: 2000,
    });
    await expectExactlyOne(id, trace);
  });

  it('a stream that breaks after it started (HTTP 200 already sent): provider_failed', async () => {
    gw.mock.configure({ scenario: 'drop_mid_stream' });
    const { res, id, trace } = await traced(chatBody({ stream: true }), bearer(teamKey()));
    expect(res.status).toBe(200);
    expect(trace).toMatchObject({ status: 'provider_failed', httpStatus: 200, stream: true });
    expect(trace.errorCode).toBeDefined();
    await expectExactlyOne(id, trace);
  });

  it('client disconnects mid-stream: client_aborted, status as sent (200)', async () => {
    gw.mock.configure({ tokens: 200, tokenDelayMs: 20 });
    const abort = new AbortController();
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(teamKey()) },
      body: JSON.stringify(chatBody({ stream: true })),
      signal: abort.signal,
    });
    const id = res.headers.get('x-tomato-request-id')!;
    await res.body!.getReader().read(); // the first chunk arrived
    abort.abort();
    const trace = await gw.traceOf(id);
    expect(trace).toMatchObject({ status: 'client_aborted', httpStatus: 200, stream: true });
    await expectExactlyOne(id, trace);
  });

  it('client disconnects before any response: client_aborted, 499 (nothing was sent)', async () => {
    gw.mock.configure({ scenario: 'hang' });
    const abort = new AbortController();
    const before = gw.traces.length;
    const pending = fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer(teamKey()) },
      body: JSON.stringify(chatBody()),
      signal: abort.signal,
    }).catch(() => undefined);
    await new Promise((r) => setTimeout(r, 150));
    abort.abort();
    await pending;
    for (let i = 0; i < 200 && gw.traces.length === before; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const trace = gw.traces.at(-1)!;
    expect(trace).toMatchObject({ status: 'client_aborted', httpStatus: 499 });
    await expectExactlyOne(trace.requestId, trace);
  });
});

describe('trace context, correlation, scope', () => {
  const T = '4bf92f3577b34da6a3ce929d0e0e4736';
  const P = '00f067aa0ba902b7';

  it('continues the caller trace (traceparent) and names our span in the response', async () => {
    const { res, trace } = await traced(chatBody(), {
      ...bearer(teamKey()),
      traceparent: `00-${T}-${P}-01`,
      'x-tomato-session-id': 'refund-session-42',
      'x-request-id': 'client-req-0001',
    });
    expect(trace).toMatchObject({
      traceId: T,
      parentSpanId: P,
      sessionId: 'refund-session-42',
      clientRequestId: 'client-req-0001',
    });
    expect(trace.spanId).not.toBe(P);
    expect(res.headers.get('traceparent')).toBe(`00-${T}-${trace.spanId}-01`);
  });

  it('without (or with an invalid) traceparent: a new trace, no parent', async () => {
    const { res, trace } = await traced(chatBody(), { ...bearer(teamKey()), traceparent: 'junk' });
    expect(trace.traceId).not.toBe(T);
    expect(trace.parentSpanId).toBeUndefined();
    expect(res.headers.get('traceparent')).toBe(`00-${trace.traceId}-${trace.spanId}-01`);
  });

  it('only the chat endpoint is traced: not health checks, not /v1/models', async () => {
    const before = gw.traces.length;
    await fetch(`${gw.baseUrl}/health`).then((r) => r.text());
    await fetch(`${gw.baseUrl}/v1/models`, { headers: bearer(teamKey()) }).then((r) => r.text());
    await new Promise((r) => setTimeout(r, 100));
    expect(gw.traces.length).toBe(before);
  });
});
