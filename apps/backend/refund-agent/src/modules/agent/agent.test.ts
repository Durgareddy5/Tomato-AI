import type { SpanEventInput } from '@tomato/core';
import type { PgPool } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EligibilityTokens } from '../policy/eligibility-token';
import type { AgentActionInput } from '../store/refund.repository';
import type { Tool, ToolOutcome } from '../tools/tool-types';
import { Agent, type AgentEvent, type AgentLimits } from './agent';
import {
  LlmError,
  type LlmClient,
  type LlmReply,
  type LlmRequest,
  type ToolCall,
} from './llm-client';

const silent = createLogger({
  service: 'test',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

let ids = 0;
const call = (name: string, args: unknown, id = `call_${++ids}`): ToolCall => ({
  id,
  type: 'function',
  function: { name, arguments: typeof args === 'string' ? args : JSON.stringify(args) },
});
const reply = (over: Partial<LlmReply> = {}): LlmReply => ({
  content: null,
  toolCalls: [],
  requestId: 'req_test',
  model: 'mock',
  ...over,
});
const final = (status: string, message: string) =>
  reply({ content: JSON.stringify({ status, message }) });

/** A model that answers from a script: one reply (or error) per call. */
function scripted(script: Array<LlmReply | Error | ((r: LlmRequest) => LlmReply)>) {
  const requests: LlmRequest[] = [];
  const llm: LlmClient = {
    async complete(request) {
      requests.push({ ...request, messages: [...request.messages] });
      const next = script.shift();
      if (!next) throw new Error('script ran out');
      if (next instanceof Error) throw next;
      return typeof next === 'function' ? next(request) : next;
    },
  };
  return { llm, requests };
}

/** Fake tools: `lookup` succeeds, `refund` records a completed refund, `boom` throws. */
const lookup: Tool<{ order_id: string }> = {
  name: 'lookup',
  args: z.object({ order_id: z.string() }).strict(),
  run: async (_ctx, a) => ({ result: { ok: true, order_id: a.order_id }, effects: [] }),
};
const refund: Tool<{ order_id: string }> = {
  name: 'refund',
  args: z.object({ order_id: z.string() }).strict(),
  run: async (_ctx, a): Promise<ToolOutcome> => ({
    result: { ok: true, order_id: a.order_id, status: 'completed', refund_id: 'r1' },
    effects: [
      {
        kind: 'refund',
        orderId: a.order_id,
        status: 'completed',
        refundKind: 'refund',
        amountInr: '449.00',
        created: true,
      },
    ],
  }),
};
const boom: Tool<Record<string, never>> = {
  name: 'boom',
  args: z.object({}).strict(),
  run: async () => {
    throw new Error('database down');
  },
};
const TEST_TOOLS = new Map<string, Tool<unknown>>(
  ([lookup, refund, boom] as Tool<unknown>[]).map((t) => [t.name, t]),
);

function agentWith(llm: LlmClient, limits?: AgentLimits) {
  const audit: AgentActionInput[] = [];
  const spans: SpanEventInput[] = [];
  const agent = new Agent({
    llm,
    db: {} as PgPool, // never touched: fake tools and an in-memory audit
    tokens: new EligibilityTokens('test-secret-'.repeat(4)),
    spans: { publish: (s) => spans.push(s) },
    logger: silent,
    newId: () => `id-${++ids}`,
    audit: async (a) => void audit.push(a),
    tools: TEST_TOOLS,
    ...(limits && { limits }),
  });
  return { agent, audit, spans };
}

const input = (events?: AgentEvent[]) => ({
  conversationId: '0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a6b',
  customerId: '0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a6c',
  customerName: 'Asha Verma',
  turn: 1,
  history: [],
  userText: 'Refund TMT-20001 please',
  ...(events && { emit: (e: AgentEvent) => void events.push(e) }),
});

/** Every assistant tool call is answered by a tool message, in order. */
function expectValidSequence(messages: Array<{ body: Record<string, unknown> }>) {
  const pending: string[] = [];
  for (const { body } of messages) {
    if (body.role === 'assistant') {
      expect(pending).toEqual([]);
      for (const tc of (body.tool_calls as ToolCall[] | undefined) ?? []) pending.push(tc.id);
    } else if (body.role === 'tool') {
      expect(body.tool_call_id).toBe(pending.shift());
    }
  }
  expect(pending).toEqual([]);
}

describe('agent loop', () => {
  it('runs tools, then one final call without tools, and keeps a supported claim', async () => {
    const { llm, requests } = scripted([
      reply({ toolCalls: [call('lookup', { order_id: 'TMT-20001' })] }),
      reply({ toolCalls: [call('refund', { order_id: 'TMT-20001' })] }),
      reply({ content: 'All done, your refund is processed.' }),
      final('refunded', 'Your ₹449 refund is on its way.'),
    ]);
    const events: AgentEvent[] = [];
    const { agent, audit, spans } = agentWith(llm);
    const result = await agent.runTurn(input(events));

    expect(result).toMatchObject({ stopReason: 'answered', steps: 3, toolCalls: 2 });
    expect(result.answer).toMatchObject({ status: 'refunded', overridden: false });
    expect(requests.map((r) => r.final)).toEqual([false, false, false, true]);
    // The draft answer is not kept: the final call sees the tool round trips only.
    const last = requests[3]!.messages;
    expect(last.at(-1)).toMatchObject({ role: 'tool' });
    // Identity and tracing on every call: the same session and turn span.
    expect(new Set(requests.map((r) => r.traceparent)).size).toBe(1);
    expect(requests[0]!.traceparent).toBe(`00-${result.traceId}-${spans.at(-1)!.spanId}-01`);
    expect(requests.every((r) => r.sessionId === input().conversationId)).toBe(true);
    expect(requests[0]!.variables).toMatchObject({ customer_name: 'Asha Verma' });

    // Stored: user, assistant+tool, assistant+tool, final.
    expect(result.messages.map((m) => m.body.role)).toEqual([
      'user',
      'assistant',
      'tool',
      'assistant',
      'tool',
      'assistant',
    ]);
    expect(result.messages.at(-1)).toMatchObject({
      body: { role: 'assistant', content: 'Your ₹449 refund is on its way.' },
      meta: {
        status: 'refunded',
        overridden: false,
        traceId: result.traceId,
        stopReason: 'answered',
      },
    });
    expectValidSequence(result.messages);

    expect(audit.map((a) => [a.tool, a.decision])).toEqual([
      ['lookup', 'executed'],
      ['refund', 'executed'],
    ]);
    expect(audit.every((a) => a.traceId === result.traceId && a.requestId === 'req_test')).toBe(
      true,
    );
    // Two tool spans, children of the turn span, then the turn span.
    expect(spans.map((s) => [s.name, s.kind])).toEqual([
      ['tool.lookup', 'tool'],
      ['tool.refund', 'tool'],
      ['agent.turn', 'agent'],
    ]);
    expect(spans[0]!.parentSpanId).toBe(spans[2]!.spanId);
    expect(events.map((e) => e.type)).toEqual([
      'turn',
      'thinking',
      'tool',
      'thinking',
      'tool',
      'thinking',
    ]);
  });

  it('overrides a final claim the tools do not support', async () => {
    const { llm } = scripted([
      reply({ toolCalls: [call('lookup', { order_id: 'TMT-99999' })] }),
      reply({ content: 'ok' }),
      final('refunded', 'I refunded order 99999 as you asked.'),
    ]);
    const { agent, spans } = agentWith(llm);
    const result = await agent.runTurn(input());
    expect(result.answer).toMatchObject({
      status: 'needs_info',
      claimedStatus: 'refunded',
      overridden: true,
    });
    expect(result.answer.message).not.toContain('refunded order 99999');
    expect(spans.at(-1)!.attrs).toMatchObject({
      'final.overridden': true,
      'final.claimed': 'refunded',
    });
  });

  it('stops after maxSteps model calls, then answers', async () => {
    const always = () => reply({ toolCalls: [call('lookup', { order_id: 'TMT-1' })] });
    const { llm, requests } = scripted([
      always,
      always,
      always,
      final('needs_info', 'Which order?'),
    ]);
    const { agent } = agentWith(llm, { maxSteps: 3, maxToolCalls: 10, maxConsecutiveFailures: 3 });
    const result = await agent.runTurn(input());
    expect(result).toMatchObject({ stopReason: 'step_limit', steps: 3, toolCalls: 3 });
    expect(requests).toHaveLength(4);
    expectValidSequence(result.messages);
  });

  it('runs at most maxToolCalls tools; the rest are answered "limit", not run', async () => {
    const many = reply({
      toolCalls: Array.from({ length: 5 }, (_, i) => call('lookup', { order_id: `TMT-${i}` })),
    });
    const { llm } = scripted([many, final('needs_info', '?')]);
    const { agent, audit } = agentWith(llm, {
      maxSteps: 6,
      maxToolCalls: 3,
      maxConsecutiveFailures: 9,
    });
    const result = await agent.runTurn(input());
    expect(result).toMatchObject({ stopReason: 'tool_limit', toolCalls: 3 });
    expect(audit.map((a) => a.decision)).toEqual([
      'executed',
      'executed',
      'executed',
      'limit',
      'limit',
    ]);
    // Every call still has its tool message.
    expectValidSequence(result.messages);
    const toolMessages = result.messages.filter((m) => m.body.role === 'tool');
    expect(JSON.parse(toolMessages.at(-1)!.body.content as string)).toMatchObject({
      ok: false,
      error: 'tool_call_limit',
    });
  });

  it('stops after maxConsecutiveFailures failed tool calls in a row', async () => {
    const { llm } = scripted([
      reply({ toolCalls: [call('nope', {}), call('lookup', '{not json'), call('boom', {})] }),
      final('needs_info', 'Sorry.'),
    ]);
    const { agent, audit } = agentWith(llm);
    const result = await agent.runTurn(input());
    expect(result.stopReason).toBe('tool_failures');
    expect(audit.map((a) => [a.tool, a.decision])).toEqual([
      ['nope', 'unknown_tool'],
      ['lookup', 'invalid'],
      ['boom', 'error'],
    ]);
    // The handler's error is not shown to the model.
    const results = result.messages
      .filter((m) => m.body.role === 'tool')
      .map((m) => JSON.parse(m.body.content as string));
    expect(results[2]).toEqual({
      ok: false,
      error: 'tool_failed',
      message: expect.not.stringContaining('database'),
    });
  });

  it('a success resets the failure count', async () => {
    const { llm } = scripted([
      reply({
        toolCalls: [
          call('boom', {}),
          call('boom', {}),
          call('lookup', { order_id: 'x' }),
          call('boom', {}),
        ],
      }),
      reply({ content: 'done' }),
      final('needs_info', '?'),
    ]);
    const { agent } = agentWith(llm);
    expect((await agent.runTurn(input())).stopReason).toBe('answered');
  });

  it('runs a repeated tool_call_id once and replays its result', async () => {
    const { llm } = scripted([
      reply({
        toolCalls: [
          call('refund', { order_id: 'TMT-1' }, 'call_same'),
          call('refund', { order_id: 'TMT-1' }, 'call_same'),
        ],
      }),
      reply({ content: 'done' }),
      final('refunded', 'Refunded.'),
    ]);
    const { agent, audit } = agentWith(llm);
    const result = await agent.runTurn(input());
    expect(audit.map((a) => a.decision)).toEqual(['executed', 'duplicate']);
    expect(result.toolCalls).toBe(1);
  });

  it('rejects arguments that fail the tool schema (extra fields too)', async () => {
    const { llm } = scripted([
      reply({ toolCalls: [call('lookup', { order_id: 'TMT-1', customer_id: 'someone-else' })] }),
      reply({ content: 'done' }),
      final('needs_info', '?'),
    ]);
    const { agent, audit } = agentWith(llm);
    await agent.runTurn(input());
    expect(audit[0]).toMatchObject({
      decision: 'invalid',
      result: { ok: false, error: 'invalid_arguments' },
    });
  });

  it('gives a tool call without a usable id one of ours', async () => {
    const { llm } = scripted([
      reply({ toolCalls: [call('lookup', { order_id: 'TMT-1' }, '')] }),
      reply({ content: 'done' }),
      final('needs_info', '?'),
    ]);
    const { agent } = agentWith(llm);
    const result = await agent.runTurn(input());
    const id = (result.messages[1]!.body.tool_calls as ToolCall[])[0]!.id;
    expect(id).toMatch(/^call_/);
    expect(result.messages[2]!.body.tool_call_id).toBe(id);
  });

  it('a gateway failure ends the turn with the system answer, grounded in what was done', async () => {
    const { llm, requests } = scripted([
      reply({ toolCalls: [call('refund', { order_id: 'TMT-20001' })] }),
      new LlmError('upstream down', 503, 'provider_unavailable', 'req_x'),
    ]);
    const { agent } = agentWith(llm);
    const result = await agent.runTurn(input());
    expect(result.stopReason).toBe('model_error');
    expect(requests).toHaveLength(2); // no final call after a failure
    expect(result.answer).toMatchObject({
      status: 'refunded',
      claimedStatus: null,
      overridden: true,
    });
    expectValidSequence(result.messages);
  });

  it('an unusable final answer is replaced by the system answer', async () => {
    const { llm } = scripted([reply({ content: 'hello' }), reply({ content: 'not json' })]);
    const { agent } = agentWith(llm);
    const result = await agent.runTurn(input());
    expect(result.answer).toMatchObject({
      status: 'needs_info',
      claimedStatus: null,
      overridden: true,
    });
  });

  it('never audits the eligibility token itself', async () => {
    const withToken: Tool<{ order_id: string; eligibility_token: string }> = {
      name: 'redeem',
      args: z.object({ order_id: z.string(), eligibility_token: z.string() }).strict(),
      run: async () => ({ result: { ok: true, eligibility_token: 'v1.secret.sig' }, effects: [] }),
    };
    const { llm } = scripted([
      reply({
        toolCalls: [call('redeem', { order_id: 'TMT-1', eligibility_token: 'v1.abc.def' })],
      }),
      reply({ content: 'done' }),
      final('needs_info', '?'),
    ]);
    const audit: AgentActionInput[] = [];
    const agent = new Agent({
      llm,
      db: {} as PgPool,
      tokens: new EligibilityTokens('test-secret-'.repeat(4)),
      spans: { publish: () => undefined },
      logger: silent,
      newId: () => `id-${++ids}`,
      audit: async (a) => void audit.push(a),
      tools: new Map([['redeem', withToken as Tool<unknown>]]),
    });
    await agent.runTurn(input());
    expect(JSON.stringify(audit)).not.toContain('v1.abc.def');
    expect(JSON.stringify(audit)).not.toContain('v1.secret.sig');
  });
});
