import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FINAL_ANSWER_FORMAT, GatewayLlm, LlmError, parseFinalClaim } from './llm-client';

/**
 * The real OpenAI SDK against a stand-in gateway: what the agent sends
 * (the registry prompt, the headers, the final turn's shape) and how it
 * reads replies and errors.
 */
interface Seen {
  path: string;
  headers: IncomingMessage['headers'];
  body: Record<string, unknown>;
}

const KEY = `tk_live_${'a'.repeat(43)}`;

describe('GatewayLlm (OpenAI SDK -> gateway)', () => {
  const seen: Seen[] = [];
  let respond: (body: Record<string, unknown>) => {
    status: number;
    json: unknown;
    headers?: Record<string, string>;
  };
  let server: Server;
  let url: string;

  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (c: Buffer) => (raw += c.toString()));
      req.on('end', () => {
        const body = JSON.parse(raw) as Record<string, unknown>;
        seen.push({ path: req.url ?? '', headers: req.headers, body });
        const r = respond(body);
        res.writeHead(r.status, { 'content-type': 'application/json', ...r.headers });
        res.end(JSON.stringify(r.json));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const llm = () =>
    new GatewayLlm({
      gatewayUrl: `${url}/`,
      apiKey: KEY,
      model: 'auto',
      prompt: { name: 'refund-agent', label: 'production' },
      route: 'refund-agent',
      timeoutMs: 5_000,
    });
  const completion = (message: Record<string, unknown>) => ({
    id: 'chatcmpl-1',
    object: 'chat.completion',
    created: 1,
    model: 'gemini-3.1-flash-lite',
    choices: [{ index: 0, message: { role: 'assistant', ...message }, finish_reason: 'stop' }],
  });
  const request = {
    messages: [{ role: 'user' as const, content: 'Refund TMT-20001' }],
    variables: { customer_name: 'Asha', today: '2026-12-23' },
    sessionId: 'conv-1',
    traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
  };

  it('names the registry prompt and sends the routing, session, trace and no-store headers', async () => {
    respond = () => ({
      status: 200,
      json: completion({
        content: null,
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'get_order_details', arguments: '{"order_id":"TMT-20001"}' },
          },
        ],
      }),
      headers: { 'x-tomato-request-id': 'req_abc' },
    });
    const out = await llm().complete({ ...request, final: false });
    const s = seen.at(-1)!;
    expect(s.path).toBe('/v1/chat/completions');
    expect(s.headers.authorization).toBe(`Bearer ${KEY}`);
    expect(s.headers['x-tomato-route']).toBe('refund-agent');
    expect(s.headers['x-tomato-session-id']).toBe('conv-1');
    expect(s.headers.traceparent).toBe(request.traceparent);
    expect(s.headers['cache-control']).toBe('no-cache, no-store');
    expect(s.body).toEqual({
      model: 'auto',
      messages: request.messages,
      prompt: { name: 'refund-agent', label: 'production', variables: request.variables },
    });
    expect(out).toEqual({
      content: null,
      toolCalls: [
        {
          id: 'call_1',
          type: 'function',
          function: { name: 'get_order_details', arguments: '{"order_id":"TMT-20001"}' },
        },
      ],
      requestId: 'req_abc',
      model: 'gemini-3.1-flash-lite',
    });
  });

  it('the final turn sends no tools and the final_answer JSON schema', async () => {
    respond = () => ({
      status: 200,
      json: completion({ content: '{"status":"needs_info","message":"Which order?"}' }),
    });
    const out = await llm().complete({ ...request, final: true });
    expect(seen.at(-1)!.body).toMatchObject({ tools: [], response_format: FINAL_ANSWER_FORMAT });
    expect(parseFinalClaim(out.content)).toEqual({ status: 'needs_info', message: 'Which order?' });
  });

  it('turns a gateway error into an LlmError with the status, code and request id', async () => {
    respond = () => ({
      status: 429,
      json: {
        error: {
          message: 'Team budget exceeded.',
          type: 'rate_limit_error',
          code: 'budget_exceeded',
        },
      },
      headers: { 'x-should-retry': 'false', 'x-tomato-request-id': 'req_budget' },
    });
    const before = seen.length;
    const error = await llm()
      .complete({ ...request, final: false })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LlmError);
    expect(error).toMatchObject({ status: 429, code: 'budget_exceeded', requestId: 'req_budget' });
    // x-should-retry: false is honoured: no retry of a used-up budget.
    expect(seen.length - before).toBe(1);
  });
});

describe('parseFinalClaim', () => {
  it.each([
    [null],
    ['not json'],
    ['{"status":"approved","message":"x"}'],
    ['{"status":"refunded"}'],
    ['{"status":"refunded","message":""}'],
  ])('rejects %s', (content) => {
    expect(parseFinalClaim(content)).toBeUndefined();
  });
});
