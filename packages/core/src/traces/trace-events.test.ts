import { describe, expect, it } from 'vitest';
import { encodeTraceEvent, parseTraceEvent, type TraceEvent } from './trace-events';

// Made-up UUIDs built by a helper: no long literal next to a "key" name,
// which secret scanners flag even for fake ids (see usage-events.test.ts).
const fakeUuid = (lastByte: string) => `0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a${lastByte}`;

const success: TraceEvent = {
  v: 1,
  requestId: 'req_0193f1b27c4a7e219a3b1c2d3e4f5a6b',
  clientRequestId: 'client-abc-123',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: '00f067aa0ba902b7',
  parentSpanId: 'b7ad6b7169203331',
  atMs: 1_766_400_000_000,
  teamId: fakeUuid('6b'),
  keyId: fakeUuid('6c'),
  keyPrefix: 'tk_live_AbCd',
  route: 'refund-agent',
  status: 'success',
  httpStatus: 200,
  stream: true,
  requestedModel: 'auto',
  provider: 'gemini',
  model: 'gemini-3.1-flash-lite',
  fallback: true,
  routingReason: 'policy default: cheapest',
  attempts: [
    { provider: 'groq', model: 'openai/gpt-oss-20b', outcome: 'chaos', ms: 0.2, retry: false },
    { provider: 'gemini', model: 'gemini-3.1-flash-lite', outcome: 'ok', ms: 812.5, retry: false },
  ],
  skipped: [{ model: 'qwen/qwen3.8-27b', provider: 'groq', reason: 'breaker_open' }],
  chaos: ['groq'],
  maxTokens: 200,
  maxTokensSource: 'client',
  finishReason: 'stop',
  usage: {
    promptTokens: 5,
    cachedTokens: 0,
    completionTokens: 10,
    reasoningTokens: 0,
    costInr: '0.0015007395000000',
    estimated: false,
  },
  latencyMs: 830.1,
  ttftMs: 402.7,
  providerMs: 812.7,
  overheadMs: 17.4,
  timings: { auth: 0.3, admit: 0.9, routing: 0.2 },
};

/** A 401: no team, no routing, no usage. */
const authFailure: TraceEvent = {
  v: 1,
  requestId: 'req_0193f1b27c4a7e219a3b1c2d3e4f5a6c',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4737',
  spanId: '00f067aa0ba902b8',
  atMs: 1_766_400_000_100,
  keyPrefix: 'tk_live_ZzZz',
  status: 'auth_error',
  httpStatus: 401,
  errorCode: 'invalid_api_key',
  stream: false,
  fallback: false,
  attempts: [],
  skipped: [],
  latencyMs: 1.2,
  timings: { auth: 0.8 },
};

const parse = (event: unknown) => parseTraceEvent(JSON.stringify(event));

describe('trace events', () => {
  it('round-trip: a served request and a 401 parse back unchanged', () => {
    expect(parseTraceEvent(encodeTraceEvent(success))).toEqual(success);
    expect(parseTraceEvent(encodeTraceEvent(authFailure))).toEqual(authFailure);
  });

  it('rejects anything that is not a valid event (the worker dead-letters it)', () => {
    expect(parseTraceEvent('not json')).toBeUndefined();
    expect(parse({ ...success, v: 2 })).toBeUndefined();
    expect(parse({ ...success, status: 'weird' })).toBeUndefined();
    expect(parse({ ...success, httpStatus: 99 })).toBeUndefined();
    expect(parse({ ...success, latencyMs: -1 })).toBeUndefined();
    expect(parse({ ...success, teamId: 'not-a-uuid' })).toBeUndefined();
  });

  it('trace context ids are W3C: lowercase hex of the right length, never all zeros', () => {
    expect(parse({ ...success, traceId: '4BF92F3577B34DA6A3CE929D0E0E4736' })).toBeUndefined();
    expect(parse({ ...success, traceId: '4bf92f35' })).toBeUndefined();
    expect(parse({ ...success, traceId: '0'.repeat(32) })).toBeUndefined();
    expect(parse({ ...success, spanId: '0'.repeat(16) })).toBeUndefined();
    expect(parse({ ...success, parentSpanId: 'xyz' })).toBeUndefined();
  });

  it('usage keeps the token invariants and an exact ₹ string', () => {
    const usage = success.usage!;
    expect(parse({ ...success, usage: { ...usage, cachedTokens: 6 } })).toBeUndefined();
    expect(parse({ ...success, usage: { ...usage, reasoningTokens: 11 } })).toBeUndefined();
    expect(parse({ ...success, usage: { ...usage, costInr: 0.0015 } })).toBeUndefined();
    expect(parse({ ...success, usage: { ...usage, costInr: '-1' } })).toBeUndefined();
  });

  it('accepts only what the database stores without rounding or overflow (migration 006)', () => {
    const usage = success.usage!;
    // cost_inr numeric(28,16): 16 decimals and 12 whole digits fit, more would be rounded.
    expect(parse({ ...success, usage: { ...usage, costInr: '1.0000000000000001' } })).toBeDefined();
    expect(parse({ ...success, usage: { ...usage, costInr: '999999999999' } })).toBeDefined();
    expect(
      parse({ ...success, usage: { ...usage, costInr: '0.00000000000000001' } }),
    ).toBeUndefined();
    expect(parse({ ...success, usage: { ...usage, costInr: '1000000000000' } })).toBeUndefined();
    // integer columns.
    expect(parse({ ...success, usage: { ...usage, promptTokens: 2 ** 31 } })).toBeUndefined();
    expect(
      parse({ ...success, attempts: [{ ...success.attempts[0]!, retryAfterMs: 2 ** 31 }] }),
    ).toBeUndefined();
    // max_tokens > 0.
    expect(parse({ ...success, maxTokens: 0 })).toBeUndefined();
  });

  it('bounded sizes: a runaway attempt list is rejected', () => {
    const attempt = success.attempts[0]!;
    expect(
      parse({ ...success, attempts: Array.from({ length: 33 }, () => attempt) }),
    ).toBeUndefined();
  });

  it('carries no prompt or response text: unknown fields are dropped', () => {
    const parsed = parse({ ...success, promptText: 'my card is 4111…' });
    expect(parsed).toEqual(success);
    expect(JSON.stringify(parsed)).not.toContain('4111');
  });

  it('`prompt` is registry metadata (name, label, version), never text', () => {
    const prompt = { name: 'refund-assistant', label: 'production', version: 2 };
    expect(parse({ ...success, prompt })?.prompt).toEqual(prompt);
    expect(parse({ ...success, prompt: 'my card is 4111…' })).toBeUndefined();
    expect(parse({ ...success, prompt: { ...prompt, version: 0 } })).toBeUndefined();
    expect(parse({ ...success, prompt: { ...prompt, name: 'Has Spaces' } })).toBeUndefined();
  });
});
