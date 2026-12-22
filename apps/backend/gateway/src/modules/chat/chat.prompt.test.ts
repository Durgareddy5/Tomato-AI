import { CACHE_ALL_ROUTES, DEFAULT_TEAM_CACHE } from '@tomato/core';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { LabeledPrompt } from '../../prompts/prompt-store';
import { startTestGateway } from '../../test-support/test-gateway';

/**
 * The `prompt` request field over real HTTP (§11.1): the gateway renders a
 * team's labelled prompt version into the system message, fills unset
 * fields from its config, and records name, label and version in the trace.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;
const TEAM = randomUUID();
const OTHER_TEAM = randomUUID();

const version = (n: number, o: Partial<LabeledPrompt> = {}): LabeledPrompt => ({
  teamId: TEAM,
  name: 'refund-assistant',
  label: 'production',
  versionId: randomUUID(),
  version: n,
  template: `v${n}. Order {{order_id}} (priority: {{priority}}). Customer note: {{note}}`,
  variables: [
    { name: 'order_id', type: 'string', required: true },
    { name: 'priority', type: 'integer', required: true },
    { name: 'note', type: 'string', required: false },
  ],
  config: { temperature: 0.2, max_tokens: 321 },
  ...o,
});

const V1 = version(1);
const V2 = version(2, { label: 'staging', config: {} });
const TOOLS = version(3, {
  label: 'tools',
  config: {
    tool_choice: { type: 'function', function: { name: 'get_order' } },
    tools: [{ type: 'function', function: { name: 'get_order', parameters: { type: 'object' } } }],
  },
});

let key: string;
let otherKey: string;

beforeAll(async () => {
  gw = await startTestGateway({ prompts: [V1, V2, TOOLS], cache: {} });
  key = gw.keys.add({ teamId: TEAM, rpm: 1000 });
  otherKey = gw.keys.add({ teamId: OTHER_TEAM, rpm: 1000 });
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', firstTokenMs: 1, tokenDelayMs: 0, tokens: 5, respond: null });
  gw.resetResilience();
});

const lastSent = () => gw.mock.received.at(-1)!;

async function chat(body: Record<string, unknown>, apiKey = key) {
  const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: 'mock-fast',
      messages: [{ role: 'user', content: 'Refund please' }],
      ...body,
    }),
  });
  return { res, json: (await res.json()) as Record<string, unknown> };
}

describe('prompt: rendering a registry prompt', () => {
  it('the label resolves to its version; the rendered text is the first (system) message', async () => {
    const { res } = await chat({
      prompt: { name: 'refund-assistant', variables: { order_id: 'A-1', priority: 2 } },
    });
    expect(res.status).toBe(200);
    expect(lastSent().messages).toEqual([
      { role: 'system', content: 'v1. Order A-1 (priority: 2). Customer note: ' },
      { role: 'user', content: 'Refund please' },
    ]);
    // The `prompt` field itself never goes upstream.
    expect(lastSent()).not.toHaveProperty('prompt');
  });

  it('the trace names the prompt, the label and the version served', async () => {
    const { res } = await chat({
      prompt: {
        name: 'refund-assistant',
        label: 'staging',
        variables: { order_id: 'A-2', priority: 1 },
      },
    });
    const trace = await gw.traceOf(res.headers.get('x-tomato-request-id')!);
    expect(trace.prompt).toEqual({ name: 'refund-assistant', label: 'staging', version: 2 });
    expect(trace.timings.prompt).toBeGreaterThanOrEqual(0);
  });

  it('a value containing {{…}} stays literal text (single pass, no injection into the template)', async () => {
    await chat({
      prompt: {
        name: 'refund-assistant',
        variables: { order_id: '{{note}}', priority: 1, note: 'x' },
      },
    });
    expect((lastSent().messages as Array<{ content: string }>)[0]!.content).toBe(
      'v1. Order {{note}} (priority: 1). Customer note: x',
    );
  });

  it("the version's config fills only what the client left unset", async () => {
    await chat({ prompt: { name: 'refund-assistant', variables: { order_id: 'A', priority: 1 } } });
    expect(lastSent()).toMatchObject({ temperature: 0.2 });
    expect(lastSent().max_tokens ?? lastSent().max_completion_tokens).toBe(321);

    await chat({
      temperature: 0.7,
      max_completion_tokens: 50,
      prompt: { name: 'refund-assistant', variables: { order_id: 'A', priority: 1 } },
    });
    expect(lastSent()).toMatchObject({ temperature: 0.7 });
    expect(lastSent().max_tokens ?? lastSent().max_completion_tokens).toBe(50);
  });

  it('tools and tool_choice from the config reach the provider', async () => {
    gw.mock.configure({
      respond: () => ({ toolCall: { name: 'get_order', arguments: '{"order_id":"A"}' } }),
    });
    const { res, json } = await chat({
      prompt: {
        name: 'refund-assistant',
        label: 'tools',
        variables: { order_id: 'A', priority: 1 },
      },
    });
    expect(res.status).toBe(200);
    expect((lastSent().tools as Array<{ function: { name: string } }>)[0]!.function.name).toBe(
      'get_order',
    );
    const message = (json.choices as Array<{ message: { tool_calls: unknown[] } }>)[0]!.message;
    expect(message.tool_calls).toHaveLength(1);
  });

  it('streams too', async () => {
    const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify({
        model: 'mock-fast',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
        prompt: { name: 'refund-assistant', variables: { order_id: 'S-1', priority: 3 } },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('data: [DONE]');
    expect((lastSent().messages as Array<{ content: string }>)[0]!.content).toContain('Order S-1');
    const trace = await gw.traceOf(res.headers.get('x-tomato-request-id')!);
    expect(trace.prompt?.version).toBe(1);
  });
});

describe('prompt: errors', () => {
  it('unknown prompt or label: 404 prompt_not_found, nothing reaches a provider', async () => {
    const before = gw.mock.received.length;
    for (const prompt of [{ name: 'nope' }, { name: 'refund-assistant', label: 'canary' }]) {
      const { res, json } = await chat({ prompt });
      expect(res.status).toBe(404);
      expect((json.error as { code: string }).code).toBe('prompt_not_found');
    }
    expect(gw.mock.received.length).toBe(before);
  });

  it("another team's key cannot render this team's prompt", async () => {
    const { res } = await chat(
      { prompt: { name: 'refund-assistant', variables: { order_id: 'A', priority: 1 } } },
      otherKey,
    );
    expect(res.status).toBe(404);
  });

  it('variables are checked against the version: 400 invalid_prompt_variables naming the first', async () => {
    const { res, json } = await chat({
      prompt: {
        name: 'refund-assistant',
        variables: { order_id: 'A', priority: 'high', extra: 1 },
      },
    });
    expect(res.status).toBe(400);
    expect(json.error).toMatchObject({
      code: 'invalid_prompt_variables',
      param: 'prompt.variables.extra',
    });
    const message = (json.error as { message: string }).message;
    expect(message).toContain('"extra" is not a variable');
    expect(message).toContain('"priority" must be an integer');

    const missing = await chat({
      prompt: { name: 'refund-assistant', variables: { priority: 1 } },
    });
    expect(missing.json.error).toMatchObject({ param: 'prompt.variables.order_id' });
  });

  it('a malformed prompt field: 400 with its path', async () => {
    for (const [prompt, param] of [
      [{ name: 'Not Valid' }, 'prompt.name'],
      [{ name: 'refund-assistant', label: 'BAD LABEL' }, 'prompt.label'],
      [{ name: 'refund-assistant', variables: [] }, 'prompt.variables'],
      [{ name: 'refund-assistant', extra: true }, 'prompt'],
      ['refund-assistant', 'prompt'],
    ] as const) {
      const { res, json } = await chat({ prompt });
      expect(res.status, JSON.stringify(prompt)).toBe(400);
      expect((json.error as { param: string }).param).toBe(param);
    }
  });

  it('a config that clashes with the request is refused, not half-applied: 400 prompt_conflict', async () => {
    // The config's tool_choice names get_order; the client's own tools do not include it.
    const { res, json } = await chat({
      tools: [{ type: 'function', function: { name: 'something_else' } }],
      prompt: {
        name: 'refund-assistant',
        label: 'tools',
        variables: { order_id: 'A', priority: 1 },
      },
    });
    expect(res.status).toBe(400);
    expect(json.error).toMatchObject({ code: 'prompt_conflict', param: 'tool_choice' });
  });

  it('prompt: null is "not set" (as SDKs send it)', async () => {
    const { res } = await chat({ prompt: null });
    expect(res.status).toBe(200);
    expect((lastSent().messages as unknown[]).length).toBe(1);
  });
});

describe('prompt: live reload and the cache', () => {
  it('a label moved in the registry is served after reload, with no restart', async () => {
    const vars = { order_id: 'R-1', priority: 1 };
    gw.promptLabels.push(version(4, { label: 'canary' }));
    await gw.prompts.reload();
    const { res } = await chat({
      prompt: { name: 'refund-assistant', label: 'canary', variables: vars },
    });
    expect(res.status).toBe(200);
    expect((lastSent().messages as Array<{ content: string }>)[0]!.content).toMatch(/^v4\./);
  });

  it('two versions with the same rendered text never share a cache entry', async () => {
    const cachedTeam = randomUUID();
    const cachedKey = gw.keys.add({
      teamId: cachedTeam,
      rpm: 1000,
      cache: {
        ...DEFAULT_TEAM_CACHE,
        enabled: true,
        version: '2026-12-22T09:00:00.000000Z',
        rules: [{ route: CACHE_ALL_ROUTES, scope: 'team', threshold: null, ttlSeconds: null }],
      },
    });
    const same = {
      template: 'Answer briefly: {{order_id}}',
      variables: [{ name: 'order_id', type: 'string' as const, required: true }],
      config: {},
    };
    gw.promptLabels.push(
      version(1, { teamId: cachedTeam, name: 'faq', label: 'a', ...same }),
      version(2, { teamId: cachedTeam, name: 'faq', label: 'b', ...same }),
    );
    await gw.prompts.reload();
    gw.mock.configure({ respond: () => ({ content: 'Orders ship within two days of payment.' }) });
    const ask = (label: string) =>
      chat(
        {
          temperature: 0,
          messages: [{ role: 'user', content: 'How long does standard shipping usually take?' }],
          prompt: { name: 'faq', label, variables: { order_id: 'Z' } },
        },
        cachedKey,
      );

    const first = await ask('a');
    expect(first.res.headers.get('x-tomato-cache')).toBe('miss');
    await gw.traceOf(first.res.headers.get('x-tomato-request-id')!);
    await new Promise((r) => setTimeout(r, 50)); // the write happens after the response
    expect((await ask('a')).res.headers.get('x-tomato-cache')).toBe('hit');
    expect((await ask('b')).res.headers.get('x-tomato-cache')).toBe('miss');
  });
});
