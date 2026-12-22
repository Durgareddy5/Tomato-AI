import OpenAI from 'openai';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestGateway } from './test-support/test-gateway';

/**
 * Compatibility tests with the official OpenAI SDK (§15A): if the SDK works
 * against the gateway unchanged, so will the 40 teams' code.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;
let client: OpenAI;
let key: string;

beforeAll(async () => {
  gw = await startTestGateway();
  key = gw.keys.add();
  client = new OpenAI({ apiKey: key, baseURL: `${gw.baseUrl}/v1`, maxRetries: 0 });
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', firstTokenMs: 5, tokens: 12, modelScenarios: null });
  gw.resetResilience();
});

const messages = [{ role: 'user' as const, content: 'hello' }];

describe('POST /v1/chat/completions via the OpenAI SDK', () => {
  it('non-streaming: returns a completion and routing headers', async () => {
    const { data, response } = await client.chat.completions
      .create({ model: 'mock-fast', messages })
      .withResponse();
    expect(data.object).toBe('chat.completion');
    expect(data.id).toMatch(/^chatcmpl-/);
    expect(data.choices[0]?.message.content).toMatch(/^Mock token1/);
    expect(data.usage?.completion_tokens).toBe(12);
    expect(response.headers.get('x-tomato-provider')).toBe('mock');
    expect(response.headers.get('x-tomato-request-id')).toMatch(/^req_/);
  });

  it('streaming: role once, content, finish_reason, usage chunk, one id', async () => {
    const stream = await client.chat.completions.create({
      model: 'mock-fast',
      messages,
      stream: true,
      stream_options: { include_usage: true },
    });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk);
    const text = chunks.map((c) => c.choices[0]?.delta.content ?? '').join('');
    expect(text).toMatch(/^Mock token1 token2/);
    expect(chunks.filter((c) => c.choices[0]?.delta.role).length).toBe(1);
    expect(chunks.some((c) => c.choices[0]?.finish_reason === 'stop')).toBe(true);
    expect(chunks.at(-1)?.choices).toEqual([]);
    expect(chunks.at(-1)?.usage?.completion_tokens).toBe(12);
    expect(new Set(chunks.map((c) => c.id)).size).toBe(1);
  });

  it('streaming tool calls assemble with the SDK stream helper', async () => {
    const runner = client.chat.completions.stream({
      model: 'mock-fast',
      messages,
      tools: [
        {
          type: 'function',
          function: { name: 'get_order_details', parameters: { type: 'object' } },
        },
      ],
    });
    const final = await runner.finalChatCompletion();
    expect(final.choices[0]?.finish_reason).toBe('tool_calls');
    expect(final.choices[0]?.message.tool_calls?.[0]).toMatchObject({
      type: 'function',
      function: { name: 'get_order_details', arguments: '{}' },
    });
  });

  it('"auto" and unknown models route to the default model', async () => {
    for (const model of ['auto', 'gpt-4o-does-not-exist']) {
      const { response } = await client.chat.completions.create({ model, messages }).withResponse();
      expect(response.headers.get('x-tomato-model')).toBe('mock-fast');
    }
  });

  it('rejects bad keys with 401 (AuthenticationError)', async () => {
    const bad = new OpenAI({
      apiKey: 'tk_live_' + 'x'.repeat(43),
      baseURL: `${gw.baseUrl}/v1`,
      maxRetries: 0,
    });
    await expect(bad.chat.completions.create({ model: 'auto', messages })).rejects.toBeInstanceOf(
      OpenAI.AuthenticationError,
    );
  });

  it('suspended team -> 403', async () => {
    const suspended = gw.keys.add({ teamStatus: 'suspended' });
    const c = new OpenAI({ apiKey: suspended, baseURL: `${gw.baseUrl}/v1`, maxRetries: 0 });
    await expect(c.chat.completions.create({ model: 'auto', messages })).rejects.toBeInstanceOf(
      OpenAI.PermissionDeniedError,
    );
  });

  it('budget_exceeded is not retried by the SDK (x-should-retry: false)', async () => {
    const usedUp = gw.keys.add({
      budgets: { daily: null, monthly: { limitMicroInr: 0n, limitTokens: null, warnPct: 80 } },
    });
    let sent = 0;
    const c = new OpenAI({
      apiKey: usedUp,
      baseURL: `${gw.baseUrl}/v1`,
      maxRetries: 2, // the SDK default: it would send a plain 429 three times
      fetch: (...args: Parameters<typeof fetch>) => {
        sent += 1;
        return fetch(...args);
      },
    });
    const error = await c.chat.completions
      .create({ model: 'auto', messages })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAI.RateLimitError);
    expect((error as InstanceType<typeof OpenAI.RateLimitError>).code).toBe('budget_exceeded');
    expect(sent).toBe(1);
  });

  it('rejects behaviour-changing params it cannot honour (400 with param)', async () => {
    const error = await client.chat.completions
      .create({ model: 'auto', messages, n: 2 })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAI.BadRequestError);
    expect((error as InstanceType<typeof OpenAI.BadRequestError>).param).toBe('n');

    const image = await client.chat.completions
      .create({
        model: 'auto',
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: 'http://x' } }] },
        ],
      })
      .catch((e: unknown) => e);
    expect((image as Error).message).toMatch(/image_url.*not supported/);
  });

  it('accepts and ignores bookkeeping params', async () => {
    const res = await client.chat.completions.create({
      model: 'auto',
      messages,
      n: 1,
      store: false,
      metadata: { a: 'b' },
      user: 'u-1',
    });
    expect(res.choices[0]?.message.content).toBeTruthy();
  });

  it('every model failing before the stream starts -> JSON 502 with the attempt chain', async () => {
    gw.mock.configure({ scenario: 'error_503' });
    const error = await client.chat.completions
      .create({ model: 'mock-fast', messages, stream: true })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OpenAI.InternalServerError);
    const apiError = error as InstanceType<typeof OpenAI.APIError>;
    expect(apiError.status).toBe(502);
    expect(apiError.code).toBe('all_providers_failed');
    // Each model: one try + one retry (5xx), then the next model.
    expect(apiError.headers?.get('x-tomato-attempts')).toBe(
      'mock/mock-fast=server;mock/mock-fast=server;mock/mock-quality=server;mock/mock-quality=server',
    );
  });

  it('provider rate limit on every model -> 429 providers_rate_limited + Retry-After', async () => {
    gw.mock.configure({ scenario: 'error_429' }); // Retry-After: 2 s, too long to wait in-request
    const error = await client.chat.completions
      .create({ model: 'mock-fast', messages })
      .catch((e: unknown) => e);
    // The SDK raises its RateLimitError: clients' usual retry handling applies.
    expect(error).toBeInstanceOf(OpenAI.RateLimitError);
    const apiError = error as InstanceType<typeof OpenAI.APIError>;
    expect(apiError.status).toBe(429);
    expect(apiError.code).toBe('providers_rate_limited');
    expect(apiError.headers?.get('retry-after')).toBe('2');
    expect(apiError.headers?.get('x-tomato-attempts')).toBe(
      'mock/mock-fast=rate_limit;mock/mock-quality=rate_limit',
    );
  });

  it('failure mid-stream -> in-band error event the SDK raises, after partial content', async () => {
    gw.mock.configure({ scenario: 'drop_mid_stream' });
    const stream = await client.chat.completions.create({
      model: 'mock-fast',
      messages,
      stream: true,
    });
    let text = '';
    const error = await (async () => {
      for await (const chunk of stream) text += chunk.choices[0]?.delta.content ?? '';
    })().catch((e: unknown) => e);
    expect(text.length).toBeGreaterThan(0);
    expect(error).toBeInstanceOf(OpenAI.APIError);
    expect((error as Error).message).toMatch(/upstream provider failed/);
  });

  it('client disconnect cancels the upstream call; finalizer runs once', async () => {
    gw.mock.configure({ tokens: 2000, firstTokenMs: 5 });
    const controller = new AbortController();
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      signal: controller.signal,
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'mock-fast', messages, stream: true }),
    });
    const requestId = res.headers.get('x-tomato-request-id') ?? '';
    const reader = res.body!.getReader();
    await reader.read();
    controller.abort();
    const line = await gw.finalLog(requestId);
    expect(line.clientClosed).toBe(true);
    expect(
      gw.logs.filter((l) => l.requestId === requestId && l.msg === 'request completed'),
    ).toHaveLength(1);
  });
});

describe('HTTP edges', () => {
  const post = (body: string, headers: Record<string, string> = {}) =>
    fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...headers },
      body,
    });

  it('malformed JSON -> 400 invalid_json in the OpenAI envelope', async () => {
    const res = await post('{"model": ');
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      error: { code: 'invalid_json', type: 'invalid_request_error' },
    });
  });

  it('body over 1 MB -> 413', async () => {
    const res = await post(
      JSON.stringify({
        model: 'auto',
        messages: [{ role: 'user', content: 'x'.repeat(1_100_000) }],
      }),
    );
    expect(res.status).toBe(413);
  });

  it('unknown route -> 404 JSON', async () => {
    const res = await fetch(`${gw.baseUrl}/v1/nope`);
    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ error: { type: 'not_found_error' } });
  });

  it('GET /v1/models lists auto and the catalog', async () => {
    const models = await client.models.list();
    const ids = models.data.map((m) => m.id);
    expect(ids).toContain('auto');
    expect(ids).toContain('mock-fast');
  });

  it('/health and /ready need no key', async () => {
    expect((await fetch(`${gw.baseUrl}/health`)).status).toBe(200);
    expect((await fetch(`${gw.baseUrl}/ready`)).status).toBe(200);
  });

  it('records gateway overhead timings in the finalizer', async () => {
    const { response } = await client.chat.completions
      .create({ model: 'mock-fast', messages, stream: true })
      .withResponse();
    const line = await gw.finalLog(response.headers.get('x-tomato-request-id') ?? '');
    const timings = line.timings as Record<string, number>;
    expect(timings.provider_ttft).toBeGreaterThan(0);
    // Overhead = time to the first byte minus the provider's share, never
    // negative. (An upper bound in wall-clock ms would fail on a busy CI
    // machine; speed under load is the load test's job, Phase 12.) The log
    // rounds each timing to 0.1 ms, so three rounded values agree to 0.15 ms.
    const { gateway_ttft: ttft, provider_ttft: provider, overhead_ttft: overhead } = timings;
    expect(overhead).toBeGreaterThanOrEqual(0);
    expect(Math.abs(overhead! - (ttft! - provider!))).toBeLessThanOrEqual(0.15 + 1e-9);
    expect(overhead).toBeLessThanOrEqual(ttft!);
  });
});
