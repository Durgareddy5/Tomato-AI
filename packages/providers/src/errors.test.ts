import { describe, expect, it } from 'vitest';
import { classifyHttpError, classifyThrown, parseRetryAfter } from './errors';

describe('classifyHttpError', () => {
  it.each([
    [429, '{}', 'rate_limit', true, false],
    [500, '{}', 'server', true, true],
    [503, 'high demand', 'server', true, true],
    [504, '', 'timeout', true, true],
    [401, '', 'auth', true, false],
    [404, 'model not found', 'unavailable', true, false],
    [400, 'This model maximum context length is 131072 tokens', 'context_length', false, false],
    [400, '{"error":{"code":"tool_use_failed"}}', 'model_output', true, false],
    [400, 'Unknown name "seed"', 'bad_request', false, false],
  ] as const)('%i %s -> %s', (status, body, kind, retryable, breaker) => {
    const e = classifyHttpError('groq', status, body, '3');
    expect(e.kind).toBe(kind);
    expect(e.retryable).toBe(retryable);
    expect(e.countsTowardBreaker).toBe(breaker);
  });

  it('keeps Retry-After for rate limits and truncates the body', () => {
    const e = classifyHttpError('gemini', 429, 'x'.repeat(2000), '3');
    expect(e.retryAfterMs).toBe(3000);
    expect(e.upstreamBody?.length).toBe(500);
  });
});

describe('parseRetryAfter', () => {
  it('reads seconds and HTTP dates', () => {
    expect(parseRetryAfter('2')).toBe(2000);
    expect(parseRetryAfter(new Date(Date.now() + 5000).toUTCString())).toBeGreaterThan(3000);
    expect(parseRetryAfter('soon')).toBeUndefined();
    expect(parseRetryAfter(undefined)).toBeUndefined();
  });
});

describe('classifyThrown', () => {
  it('maps socket and timeout codes', () => {
    expect(classifyThrown('groq', { code: 'ECONNRESET' }).kind).toBe('network');
    expect(classifyThrown('groq', { code: 'UND_ERR_BODY_TIMEOUT' }).kind).toBe('timeout');
  });
});
