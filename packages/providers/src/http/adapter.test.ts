import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { GeminiAdapter, GroqAdapter, MockAdapter } from '../adapters/adapters';
import type { ModelSpec } from '../catalog';
import { ProviderError } from '../errors';
import { createMockLlmServer, type MockLlmServer } from '../mock-server/mock-llm-server';
import {
  InMemoryThoughtSignatureStore,
  SIGNATURE_PLACEHOLDER,
} from '../signatures/thought-signatures';
import { fixture, randomSplits } from '../test-support/fixtures';
import type { ChatCompletionChunk, ChatRequest } from '../types';
import {
  OpenAICompatibleAdapter,
  UpstreamAbortedError,
  type CallContext,
} from './openai-compatible';

const spec = (over: Partial<ModelSpec> = {}): ModelSpec => ({
  id: 'mock-fast',
  provider: 'mock',
  upstreamModel: 'mock-fast',
  tier: 'fast',
  contextWindow: 1000,
  maxOutputTokens: 100,
  capabilities: { tools: true, jsonMode: true, jsonSchema: true, reasoning: false },
  timeouts: { firstTokenMs: 2_000, totalMs: 5_000 },
  ...over,
});

const ctx = (signal = new AbortController().signal): CallContext => ({
  signal,
  teamId: 'team-1',
  requestId: 'req_1',
  completionId: 'chatcmpl-gw',
  created: 123,
});

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'mock-fast',
  messages: [{ role: 'user', content: 'hello' }],
  ...over,
});

async function collect(stream: AsyncIterable<ChatCompletionChunk>) {
  const chunks: ChatCompletionChunk[] = [];
  for await (const c of stream) chunks.push(c);
  return chunks;
}

describe('OpenAI-compatible adapter against the mock LLM', () => {
  let mock: MockLlmServer;
  let adapter: MockAdapter;

  beforeAll(async () => {
    mock = createMockLlmServer({ firstTokenMs: 5, tokenDelayMs: 1, tokens: 10 });
    adapter = new MockAdapter({ baseUrl: await mock.listen(), connections: 8 });
  });
  afterAll(async () => {
    await adapter.close();
    await mock.close();
  });
  beforeEach(() => mock.configure({ scenario: 'ok', firstTokenMs: 5 }));

  it('streams normalized chunks with the gateway id and usage', async () => {
    const stream = await adapter.stream(spec(), req(), ctx());
    const chunks = await collect(stream);
    expect(chunks.every((c) => c.id === 'chatcmpl-gw' && c.created === 123)).toBe(true);
    expect(chunks.map((c) => c.choices[0]?.delta.content ?? '').join('')).toMatch(/^Mock token1/);
    expect(stream.finishReason).toBe('stop');
    expect(stream.usage?.completion_tokens).toBe(10);
  });

  it('returns a non-streaming completion with a tool call', async () => {
    const { completion } = await adapter.complete(
      spec(),
      req({ tools: [{ type: 'function', function: { name: 'lookup' } }] }),
      ctx(),
    );
    expect(completion.choices[0]?.finish_reason).toBe('tool_calls');
    expect(completion.choices[0]?.message.tool_calls?.[0]?.function.name).toBe('lookup');
  });

  it.each([
    ['error_503', 'server'],
    ['error_500', 'server'],
    ['error_429', 'rate_limit'],
    ['error_400', 'bad_request'],
  ] as const)('%s before the stream starts -> ProviderError(%s)', async (scenario, kind) => {
    mock.configure({ scenario });
    const error = await adapter.stream(spec(), req(), ctx()).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe(kind);
    if (kind === 'rate_limit') expect((error as ProviderError).retryAfterMs).toBe(2000);
  });

  it('times out when the provider never answers (first-token timeout)', async () => {
    mock.configure({ scenario: 'hang' });
    const started = Date.now();
    const error = await adapter
      .stream(spec({ timeouts: { firstTokenMs: 150, totalMs: 5_000 } }), req(), ctx())
      .catch((e: unknown) => e);
    expect((error as ProviderError).kind).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('times out when the first token is too slow even though headers came', async () => {
    mock.configure({ firstTokenMs: 1_000 });
    const stream = await adapter.stream(
      spec({ timeouts: { firstTokenMs: 150, totalMs: 5_000 } }),
      req(),
      ctx(),
    );
    const error = await collect(stream).catch((e: unknown) => e);
    expect((error as ProviderError).kind).toBe('timeout');
  });

  it('fails a stream that stalls mid-way (total timeout)', async () => {
    mock.configure({ scenario: 'stall_mid_stream' });
    const stream = await adapter.stream(
      spec({ timeouts: { firstTokenMs: 1_000, totalMs: 300 } }),
      req(),
      ctx(),
    );
    const error = await collect(stream).catch((e: unknown) => e);
    expect((error as ProviderError).kind).toBe('timeout');
  });

  it('fails a stream whose connection drops mid-way', async () => {
    mock.configure({ scenario: 'drop_mid_stream' });
    const stream = await adapter.stream(spec(), req(), ctx());
    const error = await collect(stream).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).kind).toBe('network');
  });

  it('treats a stream without finish_reason as incomplete', async () => {
    mock.configure({ scenario: 'no_finish' });
    const stream = await adapter.stream(spec(), req(), ctx());
    const error = await collect(stream).catch((e: unknown) => e);
    expect((error as ProviderError).message).toMatch(/before finish_reason/);
  });

  it('stops the upstream call when the caller aborts (client disconnected)', async () => {
    mock.configure({ firstTokenMs: 5, tokens: 1000 });
    const controller = new AbortController();
    const stream = await adapter.stream(spec(), req(), ctx(controller.signal));
    const error = await (async () => {
      let n = 0;
      for await (const _ of stream) if (++n === 3) controller.abort();
    })().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(UpstreamAbortedError);
  });
});

/** Replays recorded provider bytes in random TCP-sized pieces, and records requests. */
async function replayServer(file: string, contentType: string) {
  const bodies: Array<Record<string, unknown>> = [];
  const server: Server = createServer(async (rq, rs) => {
    let text = '';
    for await (const part of rq) text += part;
    bodies.push(JSON.parse(text));
    rs.writeHead(200, { 'content-type': contentType });
    for (const piece of randomSplits(fixture(file), bodies.length)) rs.write(piece);
    rs.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, bodies, close: () => server.close() };
}

describe('Gemini adapter with replayed Gemini responses', () => {
  it('captures signatures from a response and re-attaches them on the next turn', async () => {
    const replay = await replayServer('gemini-3.1-flash-lite.tools.sse', 'text/event-stream');
    const store = new InMemoryThoughtSignatureStore();
    const gemini = new GeminiAdapter({ apiKey: 'k', baseUrl: replay.url, signatureStore: store });
    try {
      const model = spec({ provider: 'gemini' });
      const chunks = await collect(await gemini.stream(model, req({ seed: 1 }), ctx()));
      const call = chunks.flatMap((c) => c.choices[0]?.delta.tool_calls ?? [])[0];
      expect(JSON.stringify(chunks)).not.toContain('thought_signature');
      await new Promise((r) => setTimeout(r, 10)); // signature save is fire-and-forget

      // Turn 2: the client sends the tool call back WITHOUT a signature,
      // plus a call that Groq made earlier (no signature exists for it).
      const history: ChatRequest = req({
        messages: [
          { role: 'user', content: 'refund TMT-1042' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                id: call?.id ?? '',
                type: 'function',
                function: { name: 'get_order_details', arguments: '{}' },
              },
            ],
          },
          { role: 'tool', tool_call_id: call?.id ?? '', content: '{"status":"delivered"}' },
          {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'fc_from_groq', type: 'function', function: { name: 'x', arguments: '{}' } },
            ],
          },
          { role: 'tool', tool_call_id: 'fc_from_groq', content: '{}' },
        ],
      });
      const result = await gemini.stream(model, history, ctx());
      await collect(result);

      const sent = replay.bodies[1] as {
        messages: Array<{
          tool_calls?: Array<{ extra_content?: { google: { thought_signature: string } } }>;
        }>;
      };
      expect(sent.messages[1]?.tool_calls?.[0]?.extra_content?.google.thought_signature).toMatch(
        /^ErYB/,
      );
      expect(sent.messages[3]?.tool_calls?.[0]?.extra_content?.google.thought_signature).toBe(
        SIGNATURE_PLACEHOLDER,
      );
      // Gemini rejects `seed`: dropped and reported, not sent.
      expect(replay.bodies[0]).not.toHaveProperty('seed');
      expect(replay.bodies[0]).toMatchObject({ stream_options: { include_usage: true } });
    } finally {
      await gemini.close();
      replay.close();
    }
  });

  it('reports dropped params to the caller', async () => {
    const replay = await replayServer('gemini-3.1-flash-lite.text.sse', 'text/event-stream');
    const gemini = new GeminiAdapter({
      apiKey: 'k',
      baseUrl: replay.url,
      signatureStore: new InMemoryThoughtSignatureStore(),
    });
    try {
      const stream = await gemini.stream(
        spec({ provider: 'gemini' }),
        req({ seed: 1, presence_penalty: 0.2, temperature: 0.3 }),
        ctx(),
      );
      await collect(stream);
      expect(stream.droppedParams).toEqual(['seed', 'presence_penalty']);
      expect(replay.bodies[0]).toMatchObject({ temperature: 0.3 });
    } finally {
      await gemini.close();
      replay.close();
    }
  });
});

describe('Groq adapter with a replayed Groq response', () => {
  it('never forwards vendor fields from the client (Groq rejects extra_content)', async () => {
    const replay = await replayServer('groq-gpt-oss-20b.text.sse', 'text/event-stream');
    const groq = new GroqAdapter({ apiKey: 'k', baseUrl: replay.url });
    try {
      const messages = [
        { role: 'developer', content: 'Be terse.' },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: 'b' },
          ],
          name: 'u',
        },
        {
          role: 'assistant',
          content: 'ok',
          extra_content: { google: { thought_signature: 'x' } },
        },
      ] as unknown as ChatRequest['messages'];
      const stream = await groq.stream(
        spec({ provider: 'groq' }),
        req({ messages, user: 'end-user-7' }),
        ctx(),
      );
      const chunks = await collect(stream);
      expect(chunks.length).toBeGreaterThan(1);
      expect(replay.bodies[0]).toMatchObject({
        messages: [
          { role: 'system', content: 'Be terse.' },
          { role: 'user', content: 'a\nb' },
          { role: 'assistant', content: 'ok' },
        ],
      });
      expect(JSON.stringify(replay.bodies[0])).not.toMatch(/extra_content|"name"|end-user-7/);
    } finally {
      await groq.close();
      replay.close();
    }
  });
});

it('OpenAICompatibleAdapter is the base of every adapter', () => {
  const a = new MockAdapter({ baseUrl: 'http://127.0.0.1:1/v1' });
  expect(a).toBeInstanceOf(OpenAICompatibleAdapter);
  void a.close();
});
