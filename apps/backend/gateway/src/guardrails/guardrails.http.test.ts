import {
  DEFAULT_GUARDRAILS,
  encodeTraceEvent,
  parseTraceEvent,
  type GuardrailPolicy,
} from '@tomato/core';
import type { MockRequest } from '@tomato/providers';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { startTestGateway } from '../test-support/test-gateway';
import { TOKEN_PATTERN } from './pii/pii-tokens';

/**
 * Phase 7 over real HTTP, gateway + mock LLM (§8): what reaches the
 * provider, what the client gets back, and what the trace records.
 */
let gw: Awaited<ReturnType<typeof startTestGateway>>;

beforeAll(async () => {
  gw = await startTestGateway();
});
afterAll(async () => gw.close());
beforeEach(() => {
  gw.mock.configure({ scenario: 'ok', firstTokenMs: 1, tokenDelayMs: 0, tokens: 5, respond: null });
  gw.resetResilience();
  gw.piiVault.failing = false;
});

const PHONE = '+91 98765 43210';
const key = (guardrails: Partial<GuardrailPolicy> = {}, teamId = randomUUID()) =>
  gw.keys.add({ teamId, guardrails: { ...DEFAULT_GUARDRAILS, ...guardrails } });

async function chat(
  apiKey: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
) {
  const res = await fetch(`${gw.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}`, ...headers },
    body: JSON.stringify({ model: 'auto', ...body }),
  });
  const text = await res.text();
  const id = res.headers.get('x-tomato-request-id')!;
  const trace = await gw.traceOf(id);
  // Every trace must survive the worker's own parse.
  expect(parseTraceEvent(encodeTraceEvent(trace))).toEqual(trace);
  return { res, text, json: () => JSON.parse(text) as ResponseBody, id, trace };
}

/** The parts of a chat response (or error) these tests read. */
interface ResponseBody {
  choices: Array<{ message: { content: string } }>;
  usage: { completion_tokens: number };
  error: { type: string; code: string; param: string; message: string };
}

/** What the mock (the "provider") received last, as JSON text. */
const upstream = () => JSON.stringify(gw.mock.received.at(-1));
const lastUser = (body: MockRequest) => String(body.messages?.at(-1)?.content ?? '');
const tokensOf = (text: string) => [...text.matchAll(TOKEN_PATTERN)].map((m) => m[0]);
/** The mock answers by repeating every token it was sent (as a model referring to the number would). */
const echoTokens = (chunkChars = 4) =>
  gw.mock.configure({
    respond: (body) => ({
      content: `Calling ${tokensOf(lastUser(body)).join(' and ')} now.`,
      chunkChars,
    }),
  });

/** The `content` deltas of an SSE body, joined. */
const sseContent = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)) as { choices: Array<{ delta?: { content?: string } }> })
    .map((c) => c.choices[0]?.delta?.content ?? '')
    .join('');

describe('blocked topics (§8.3)', () => {
  it('400 content_policy_violation, nothing reaches a provider or the vault, traced as policy_blocked', async () => {
    const k = key({ blockedTopics: ['crypto trading'] });
    const before = gw.mock.stats.requests;
    const stored = gw.piiVault.entries.size;
    const { res, json, trace } = await chat(k, {
      messages: [{ role: 'user', content: `Crypto-Trading tips? Call ${PHONE}` }],
    });
    expect(res.status).toBe(400);
    expect(json().error).toMatchObject({
      type: 'invalid_request_error',
      code: 'content_policy_violation',
      param: 'messages',
    });
    expect(json().error.message).toContain('crypto trading');
    expect(gw.mock.stats.requests).toBe(before);
    expect(gw.piiVault.entries.size).toBe(stored);
    expect(trace).toMatchObject({
      status: 'policy_blocked',
      httpStatus: 400,
      errorCode: 'content_policy_violation',
    });
    expect(trace.guardrails?.blockedTopic).toBe('crypto trading');
    // The preview is kept (an error) but never with the raw number.
    expect(trace.previews?.prompt).toBe('Crypto-Trading tips? Call [PHONE_REDACTED]');
  });

  it('the same text is fine for a team that has not blocked it', async () => {
    const { res } = await chat(key(), { messages: [{ role: 'user', content: 'crypto trading?' }] });
    expect(res.status).toBe(200);
  });
});

describe('PII, pii_mode restore (§8.2)', () => {
  it('non-stream: the provider sees a token, the client gets the value back', async () => {
    echoTokens();
    const { res, json, trace } = await chat(key(), {
      messages: [{ role: 'user', content: `Call me on ${PHONE} about TMT-1042` }],
    });
    expect(res.status).toBe(200);
    expect(upstream()).not.toContain('98765');
    expect(upstream()).toMatch(/Call me on \[PHONE_[0-9a-f]{10}\] about TMT-1042/);
    expect(json().choices[0]!.message.content).toBe(`Calling ${PHONE} now.`);
    expect(res.headers.get('x-tomato-pii')).toBe('tokens');
    expect(trace.guardrails).toMatchObject({
      piiMode: 'restore',
      piiTypes: ['PHONE'],
      piiVault: 'stored',
      piiApplied: 'tokens',
      piiRestored: { PHONE: 1 },
      piiScope: `r:${trace.requestId}`,
    });
    // Previews come from what went upstream and from the model: tokens, never values.
    expect(trace.previews?.prompt).toMatch(/^Call me on \[PHONE_[0-9a-f]{10}\] about TMT-1042$/);
    expect(trace.previews?.response).toMatch(/^Calling \[PHONE_[0-9a-f]{10}\] now\.$/);
    expect(JSON.stringify(trace)).not.toContain('98765');
  });

  it('stream: tokens split across chunks are restored for the client', async () => {
    for (const size of [1, 3, 7]) {
      echoTokens(size);
      const { res, text, trace } = await chat(key(), {
        stream: true,
        messages: [{ role: 'user', content: `mail a.b@example.com or call ${PHONE}` }],
      });
      expect(res.status).toBe(200);
      expect(sseContent(text), `chunks of ${size}`).toBe(
        `Calling a.b@example.com and ${PHONE} now.`,
      );
      expect(trace.guardrails?.piiRestored).toEqual({ EMAIL: 1, PHONE: 1 });
      expect(trace.previews?.response).not.toContain('example.com');
    }
  });

  it('a conversation keeps one token per value across turns (X-Tomato-Session-Id)', async () => {
    const k = key();
    const session = { 'x-tomato-session-id': `conv-${randomUUID()}` };
    await chat(k, { messages: [{ role: 'user', content: `call ${PHONE}` }] }, session);
    const first = tokensOf(upstream());
    await chat(k, { messages: [{ role: 'user', content: 'call 9876543210 again' }] }, session);
    expect(tokensOf(upstream())).toEqual(first);
  });

  it('vault down: fails closed to masks, nothing raw goes upstream, the answer still comes', async () => {
    gw.piiVault.failing = true;
    const { res, trace } = await chat(key(), {
      messages: [{ role: 'user', content: `call ${PHONE}` }],
    });
    expect(res.status).toBe(200);
    expect(upstream()).toContain('call [PHONE_REDACTED]');
    expect(res.headers.get('x-tomato-pii')).toBe('masks');
    expect(trace.guardrails).toMatchObject({ piiVault: 'unavailable', piiApplied: 'masks' });
  });

  it('store_prompts off: no previews at all', async () => {
    const { trace } = await chat(key({ storePrompts: false }), {
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(trace.previews).toBeUndefined();
  });
});

describe('PII, pii_mode mask and tokenize_only, and the restore API', () => {
  it('mask: masks go upstream and back; nothing is stored', async () => {
    gw.mock.configure({ respond: (body) => ({ content: `echo: ${lastUser(body)}` }) });
    const stored = gw.piiVault.entries.size; // the vault is shared by this file's tests
    const { json } = await chat(key({ piiMode: 'mask' }), {
      messages: [{ role: 'user', content: `call ${PHONE}` }],
    });
    expect(upstream()).toContain('call [PHONE_REDACTED]');
    expect(json().choices[0]!.message.content).toBe('echo: call [PHONE_REDACTED]');
    expect(gw.piiVault.entries.size).toBe(stored);
  });

  it('tokenize_only: the client gets tokens, then restores them through the API, for its own team only', async () => {
    echoTokens();
    const teamId = randomUUID();
    const k = key({ piiMode: 'tokenize_only' }, teamId);
    const { json, id } = await chat(k, { messages: [{ role: 'user', content: `call ${PHONE}` }] });
    const answer = json().choices[0]!.message.content as string;
    expect(answer).toMatch(/^Calling \[PHONE_[0-9a-f]{10}\] now\.$/);

    const restore = (apiKey: string, body: Record<string, unknown>) =>
      fetch(`${gw.baseUrl}/v1/pii/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
      });
    const ok = await restore(k, { text: answer, request_id: id });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: `Calling ${PHONE} now.`, restored: 1 });

    // The restore is audited through its own trace (kind pii_restore): type and count, no value.
    const restoreTrace = await gw.traceOf(ok.headers.get('x-tomato-request-id')!);
    expect(restoreTrace).toMatchObject({
      kind: 'pii_restore',
      teamId,
      guardrails: { piiRestored: { PHONE: 1 }, piiScope: `r:${id}` },
    });
    expect(JSON.stringify(restoreTrace)).not.toContain('98765');

    // Another team, the same token: nothing comes back.
    const other = await restore(key(), { text: answer, request_id: id });
    expect(await other.json()).toEqual({ text: answer, restored: 0 });
    // The wrong scope: nothing either.
    const wrongScope = await restore(k, { text: answer, session_id: 'not-that-one' });
    expect(await wrongScope.json()).toEqual({ text: answer, restored: 0 });
  });

  it('the restore API validates its input and needs a key', async () => {
    const post = (body: unknown, auth = `Bearer ${key()}`) =>
      fetch(`${gw.baseUrl}/v1/pii/restore`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: auth },
        body: JSON.stringify(body),
      });
    expect(
      (await post({ text: 'x', request_id: 'req_' + '0'.repeat(32) }, 'Bearer nope')).status,
    ).toBe(401);
    for (const bad of [
      { text: 'x' }, // no scope
      { text: 'x', request_id: 'req_' + '0'.repeat(32), session_id: 's' }, // both
      { text: 'x', request_id: 'not-a-request-id' },
      { text: '', session_id: 's' },
      { text: 'x', session_id: 's', extra: 1 },
    ]) {
      expect((await post(bad)).status, JSON.stringify(bad)).toBe(400);
    }
  });
});

describe('JSON-schema output (§8.4)', () => {
  const format = {
    type: 'json_schema',
    json_schema: {
      name: 'refund',
      schema: {
        type: 'object',
        properties: { order_id: { type: 'string' }, refund_inr: { type: 'number' } },
        required: ['order_id', 'refund_inr'],
        additionalProperties: false,
      },
    },
  };
  const ask = {
    messages: [{ role: 'user', content: 'Refund for TMT-1042?' }],
    response_format: format,
  };

  it('valid at once: no repair', async () => {
    gw.mock.configure({ respond: () => ({ content: '{"order_id":"TMT-1042","refund_inr":499}' }) });
    const { res, trace } = await chat(key(), ask);
    expect(res.headers.get('x-tomato-schema')).toBe('valid');
    expect(trace.guardrails).toMatchObject({ schemaResult: 'valid', repair: 'none' });
  });

  it('invalid, then repaired by exactly one more call; both calls are charged together', async () => {
    let calls = 0;
    gw.mock.configure({
      respond: () =>
        ++calls === 1
          ? { content: 'Sure! {"order_id":"TMT-1042"}' }
          : { content: '{"order_id":"TMT-1042","refund_inr":499}' },
    });
    const { res, json, trace } = await chat(key(), ask);
    expect(calls).toBe(2);
    expect(res.headers.get('x-tomato-schema')).toBe('repaired');
    expect(JSON.parse(json().choices[0]!.message.content)).toEqual({
      order_id: 'TMT-1042',
      refund_inr: 499,
    });
    // The repair request: the conversation, the bad answer, and what was wrong.
    const repairBody = gw.mock.received.at(-1) as MockRequest;
    expect(repairBody.messages?.at(-2)).toMatchObject({
      role: 'assistant',
      content: 'Sure! {"order_id":"TMT-1042"}',
    });
    expect(lastUser(repairBody)).toContain('the response is not valid JSON');
    expect(trace.guardrails).toMatchObject({ schemaResult: 'repaired', repair: 'attempted' });
    // One ledger charge for both calls: usage summed (each mock answer is >= 1 completion token).
    expect(json().usage.completion_tokens).toBeGreaterThanOrEqual(1);
    expect(trace.usage?.completionTokens).toBeGreaterThanOrEqual(2);
  });

  it('still invalid after the repair: flagged, never a second repair', async () => {
    let calls = 0;
    gw.mock.configure({ respond: () => (++calls, { content: '{"order_id":1}' }) });
    const { res, trace } = await chat(key(), ask);
    expect(calls).toBe(2);
    expect(res.headers.get('x-tomato-schema')).toBe('invalid');
    expect(trace.guardrails).toMatchObject({ schemaResult: 'invalid', repair: 'attempted' });
  });

  it('a stream cannot be repaired: it is flagged in the trace', async () => {
    gw.mock.configure({ respond: () => ({ content: 'not json' }) });
    const { res, trace } = await chat(key(), { ...ask, stream: true });
    expect(res.status).toBe(200);
    expect(trace.guardrails).toMatchObject({ schemaResult: 'invalid', repair: 'not_possible' });
  });

  it('restores PII inside the JSON before checking it, and the provider never sees it', async () => {
    gw.mock.configure({
      respond: (body) => ({
        content: JSON.stringify({
          order_id: 'TMT-1042',
          refund_inr: 1,
          phone: tokensOf(lastUser(body))[0],
        }),
      }),
    });
    const withPhone = {
      ...ask,
      messages: [{ role: 'user', content: `Refund TMT-1042, call ${PHONE}` }],
      response_format: {
        ...format,
        json_schema: {
          ...format.json_schema,
          schema: {
            ...format.json_schema.schema,
            properties: {
              ...format.json_schema.schema.properties,
              phone: { type: 'string', pattern: '^\\+91' },
            },
          },
        },
      },
    };
    const { json, res } = await chat(key(), withPhone);
    expect(res.headers.get('x-tomato-schema')).toBe('valid');
    expect(JSON.parse(json().choices[0]!.message.content).phone).toBe(PHONE);
    expect(upstream()).not.toContain('98765');
  });
});
