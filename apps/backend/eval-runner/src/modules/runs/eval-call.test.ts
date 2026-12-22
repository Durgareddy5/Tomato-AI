import { describe, expect, it } from 'vitest';
import { buildEvalRequest, evalHeaders, judgeReply } from './eval-call';
import type { GatewayReply } from './gateway-client';
import type { RunCase, RunPromptVersion } from './run-store';

const version: RunPromptVersion = {
  id: 'v-1',
  version: 2,
  template: 'Order {{order_id}}. Facts: {{facts}}',
  variables: [
    { name: 'order_id', type: 'string', required: true },
    { name: 'facts', type: 'string', required: true },
  ],
  config: { temperature: 0.9, max_tokens: 300, tool_choice: 'auto' },
};

const decisionCase = (variables: Record<string, unknown>): RunCase => ({
  id: 'c-1',
  position: 1,
  name: 'eligible',
  input: { variables, messages: [{ role: 'user', content: 'Refund please' }] },
  scorer: 'exact_decision',
  expected: { decision: 'refunded', field: 'decision' },
});

const reply = (status: number, body: unknown, extra: Partial<GatewayReply> = {}): GatewayReply => ({
  status,
  body,
  requestId: 'req-1',
  retryAfterMs: null,
  latencyMs: 42,
  ...extra,
});

describe('buildEvalRequest', () => {
  const run = { id: 'run-1', settings: { temperature: 0 } };

  it('renders the exact version, then the case conversation, on the named model', () => {
    const built = buildEvalRequest(
      run,
      version,
      decisionCase({ order_id: 'A-1', facts: 'x=1' }),
      'mock-fast',
    );
    expect(built).toEqual({
      ok: true,
      body: {
        max_tokens: 300,
        tool_choice: 'auto',
        model: 'mock-fast',
        temperature: 0,
        messages: [
          { role: 'system', content: 'Order A-1. Facts: x=1' },
          { role: 'user', content: 'Refund please' },
        ],
      },
    });
  });

  it("uses the run's temperature, never the version's", () => {
    const built = buildEvalRequest(run, version, decisionCase({ order_id: 'A', facts: 'f' }), 'm');
    expect(built.ok && built.body.temperature).toBe(0);
  });

  it('a value with {{…}} stays literal: single-pass rendering', () => {
    const built = buildEvalRequest(
      run,
      version,
      decisionCase({ order_id: '{{facts}}', facts: 'f' }),
      'm',
    );
    const system = built.ok ? (built.body.messages as Array<{ content: string }>)[0]!.content : '';
    expect(system).toBe('Order {{facts}}. Facts: f');
  });

  it('variables that do not fit the version: no call, an error naming them', () => {
    const built = buildEvalRequest(run, version, decisionCase({ order_id: 7, extra: 'x' }), 'm');
    expect(built.ok).toBe(false);
    if (!built.ok) {
      expect(built.error).toMatch(/^invalid_variables: /);
      expect(built.error).toContain('"extra" is not a variable');
      expect(built.error).toContain('"order_id" must be a string');
      expect(built.error).toContain('"facts" is required');
    }
  });
});

describe('evalHeaders', () => {
  it('no fallback, no cache, its own route, one session per run', () => {
    expect(evalHeaders('run-9')).toEqual({
      'x-tomato-fallback': 'off',
      'cache-control': 'no-cache, no-store',
      'x-tomato-route': 'eval',
      'x-tomato-session-id': 'eval-run-9',
    });
  });
});

describe('judgeReply', () => {
  it('200: the content, the tool calls and the usage', () => {
    const verdict = judgeReply(
      reply(200, {
        choices: [
          {
            message: {
              content: null,
              tool_calls: [{ function: { name: 'get_order', arguments: '{"order_id":"A"}' } }],
            },
          },
        ],
        usage: { prompt_tokens: 120, completion_tokens: 9 },
      }),
    );
    expect(verdict).toEqual({
      kind: 'answered',
      output: { content: null, toolCalls: [{ name: 'get_order', arguments: '{"order_id":"A"}' }] },
      promptTokens: 120,
      completionTokens: 9,
    });
  });

  it('200 without a message is a failed cell, not a crash', () => {
    expect(judgeReply(reply(200, 'oops'))).toEqual({
      kind: 'failed',
      error: '200 without choices[0].message',
    });
  });

  it('429 rate limits wait the Retry-After (capped at 60 s), or 5 s without one', () => {
    const limited = (code: string, retryAfterMs: number | null) =>
      judgeReply(reply(429, { error: { code, message: 'slow down' } }, { retryAfterMs }));
    expect(limited('providers_rate_limited', 7_000)).toEqual({ kind: 'retry', waitMs: 7_000 });
    expect(limited('rate_limit_exceeded', null)).toEqual({ kind: 'retry', waitMs: 5_000 });
    expect(limited('rate_limit_exceeded', 600_000)).toEqual({ kind: 'retry', waitMs: 60_000 });
  });

  it('a used-up budget, a refused key: the run stops (waiting fixes neither)', () => {
    expect(judgeReply(reply(429, { error: { code: 'budget_exceeded', message: 'no' } })).kind).toBe(
      'fatal',
    );
    expect(judgeReply(reply(401, { error: { code: 'invalid_api_key', message: 'no' } })).kind).toBe(
      'fatal',
    );
    expect(judgeReply(reply(403, {})).kind).toBe('fatal');
  });

  it('any other error fails only this cell, with the gateway code and message', () => {
    expect(
      judgeReply(reply(502, { error: { code: 'provider_error', message: 'upstream 500' } })),
    ).toEqual({ kind: 'failed', error: '502 provider_error: upstream 500' });
    expect(judgeReply(reply(500, '<html>'))).toEqual({ kind: 'failed', error: '500 error' });
  });
});
