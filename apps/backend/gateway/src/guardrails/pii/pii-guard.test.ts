import { DEFAULT_GUARDRAILS, type GuardrailPolicy, type PiiMode } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import type { ChatCompletion, ChatRequest } from '@tomato/providers';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { PiiCipher } from '../../pii-vault/pii-cipher';
import { MemoryPiiVaultBackend, PiiVault } from '../../pii-vault/pii-vault';
import { PiiGuard, restoreCompletion, vaultScope } from './pii-guard';
import { TOKEN_PATTERN } from './pii-tokens';

const TEAM = '11111111-1111-7111-8111-111111111111';
const OTHER_TEAM = '22222222-2222-7222-8222-222222222222';
const silent = createLogger({
  service: 't',
  level: 'silent',
  destination: new Writable({ write: (_c, _e, cb) => cb() }),
});

function setup() {
  const backend = new MemoryPiiVaultBackend();
  const cipher = new PiiCipher(Buffer.alloc(32, 3));
  return { backend, guard: new PiiGuard(new PiiVault(backend, cipher), cipher, silent) };
}

const policy = (
  piiMode: PiiMode = 'restore',
  extra: Partial<GuardrailPolicy> = {},
): GuardrailPolicy => ({
  ...DEFAULT_GUARDRAILS,
  piiMode,
  ...extra,
});

const request = (...contents: string[]): ChatRequest => ({
  model: 'auto',
  messages: contents.map((content) => ({ role: 'user' as const, content })),
});
const userTexts = (req: ChatRequest) => req.messages.map((m) => m.content as string);
const tokensIn = (text: string) => [...text.matchAll(TOKEN_PATTERN)].map((m) => m[0]);

const protect = (
  guard: PiiGuard,
  req: ChatRequest,
  p = policy(),
  scope = 'r:req_1',
  teamId = TEAM,
) => guard.protect(req, { teamId, scope, requestId: 'req_1', policy: p });

const completion = (content: string | null, args?: string): ChatCompletion => ({
  id: 'c',
  object: 'chat.completion',
  created: 0,
  model: 'm',
  choices: [
    {
      index: 0,
      message: {
        role: 'assistant',
        content,
        refusal: null,
        ...(args !== undefined && {
          tool_calls: [
            { id: 't', type: 'function' as const, function: { name: 'send_sms', arguments: args } },
          ],
        }),
      },
      logprobs: null,
      finish_reason: 'stop',
    },
  ],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
});

describe('PiiGuard.protect', () => {
  it('the doc example: the phone becomes a token, the order ID stays', async () => {
    const { guard, backend } = setup();
    const { request: out, report } = await protect(
      guard,
      request('Call me on 9876543210 about TMT-1042'),
    );
    const [text] = userTexts(out);
    expect(text).toMatch(/^Call me on \[PHONE_[0-9a-f]{10}\] about TMT-1042$/);
    expect(report).toEqual({
      mode: 'restore',
      found: { PHONE: 1 },
      vault: 'stored',
      applied: 'tokens',
    });
    expect(backend.entries.size).toBe(1);
    expect(JSON.stringify([...backend.entries])).not.toContain('9876543210');
  });

  it('consistent: one value (in any spelling, in any message) gets one token', async () => {
    const { guard } = setup();
    const { request: out, report } = await protect(
      guard,
      request('my number is +91 98765 43210', 'again: 9876543210, mail X@Y.in or x@y.in'),
    );
    const tokens = userTexts(out).flatMap(tokensIn);
    expect(tokens).toHaveLength(4);
    expect(tokens[0]).toBe(tokens[1]); // both phones
    expect(tokens[2]).toBe(tokens[3]); // both emails
    expect(report.found).toEqual({ PHONE: 1, EMAIL: 1 });
  });

  it('tokens differ between scopes and between teams', async () => {
    const { guard } = setup();
    const token = async (scope: string, team = TEAM) =>
      tokensIn(
        userTexts((await protect(guard, request('9876543210'), policy(), scope, team)).request)[0]!,
      )[0];
    const a = await token('s:conv-1');
    expect(await token('s:conv-1')).toBe(a);
    expect(await token('s:conv-2')).not.toBe(a);
    expect(await token('s:conv-1', OTHER_TEAM)).not.toBe(a);
  });

  it('covers every text: string and part contents, any role, earlier tool-call arguments', async () => {
    const { guard } = setup();
    const req: ChatRequest = {
      model: 'auto',
      messages: [
        { role: 'system', content: 'Agent for priya@example.com' },
        { role: 'user', content: [{ type: 'text', text: 'PAN ABCPE1234F' }] },
        {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 't1',
              type: 'function',
              function: { name: 'sms', arguments: '{"phone":"9876543210"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 't1', content: 'sent to 9876543210' },
      ],
    };
    const { request: out, report } = await protect(guard, req);
    const all = JSON.stringify(out.messages);
    for (const raw of ['priya@example.com', 'ABCPE1234F', '9876543210'])
      expect(all).not.toContain(raw);
    const args = (out.messages[2] as { tool_calls: Array<{ function: { arguments: string } }> })
      .tool_calls[0]!.function.arguments;
    expect(JSON.parse(args)).toEqual({ phone: expect.stringMatching(/^\[PHONE_[0-9a-f]{10}\]$/) });
    expect(report.found).toEqual({ EMAIL: 1, PAN: 1, PHONE: 1 });
  });

  it('never changes the client object', async () => {
    const { guard } = setup();
    const req = request('call 9876543210');
    const before = JSON.stringify(req);
    await protect(guard, req);
    expect(JSON.stringify(req)).toBe(before);
  });

  it('no PII: the request is passed on as it is, without touching the vault', async () => {
    const { guard, backend } = setup();
    const req = request('Where is order TMT-1042? It cost ₹1,299.00 on 2026-12-20.');
    const out = await protect(guard, req);
    expect(out.request).toBe(req);
    expect(out.report).toEqual({
      mode: 'restore',
      found: {},
      vault: 'not_needed',
      applied: 'none',
    });
    expect(backend.entries.size).toBe(0);
  });

  it('mask mode: values are replaced for good, nothing is stored', async () => {
    const { guard, backend } = setup();
    const out = await protect(guard, request('call 9876543210, PAN ABCPE1234F'), policy('mask'));
    expect(userTexts(out.request)[0]).toBe('call [PHONE_REDACTED], PAN [PAN_REDACTED]');
    expect(out.report).toMatchObject({ vault: 'not_needed', applied: 'masks' });
    expect(out.session.enabled).toBe(false);
    expect(backend.entries.size).toBe(0);
  });

  it('fails closed: vault down -> the request is masked, raw PII never goes upstream', async () => {
    const { guard, backend } = setup();
    backend.failing = true;
    const out = await protect(guard, request('call 9876543210'));
    expect(userTexts(out.request)[0]).toBe('call [PHONE_REDACTED]');
    expect(out.report).toMatchObject({ vault: 'unavailable', applied: 'masks' });
    expect(out.session.enabled).toBe(false);
  });

  it('a token collision in the vault -> masked, never another value restored', async () => {
    const { guard, backend } = setup();
    await protect(guard, request('call 9876543210'), policy(), 's:c');
    // Make the stored entry belong to a different value (same key, other fingerprint).
    const [key, entry] = [...backend.entries][0]!;
    backend.entries.set(key, { ...entry, stored: 'f'.repeat(64) + entry.stored.slice(64) });
    const out = await protect(guard, request('call 9876543210'), policy(), 's:c');
    expect(out.report).toMatchObject({ vault: 'collision', applied: 'masks' });
    expect(userTexts(out.request)[0]).toBe('call [PHONE_REDACTED]');
  });

  it('two values of one request whose token suffixes collide -> masked, never mixed up', async () => {
    // Fingerprints that differ, but only after the 10 characters a token keeps.
    class CollidingCipher extends PiiCipher {
      override fingerprint(teamId: string, scope: string, type: string, canonical: string) {
        return 'a'.repeat(10) + super.fingerprint(teamId, scope, type, canonical).slice(10);
      }
    }
    const backend = new MemoryPiiVaultBackend();
    const cipher = new CollidingCipher(Buffer.alloc(32, 3));
    const guard = new PiiGuard(new PiiVault(backend, cipher), cipher, silent);
    const out = await protect(guard, request('call 9876543210 or 8765432109'));
    expect(out.report).toMatchObject({ vault: 'collision', applied: 'masks' });
    expect(userTexts(out.request)[0]).toBe('call [PHONE_REDACTED] or [PHONE_REDACTED]');
    expect(backend.entries.size).toBe(0);
  });

  it('the vault keeps values for the team TTL', async () => {
    const { guard, backend } = setup();
    await protect(guard, request('call 9876543210'), policy('restore', { piiTtlSeconds: 600 }));
    expect([...backend.entries.values()][0]?.ttlSeconds).toBe(600);
  });

  it('vaultScope: the conversation when named, else the request', () => {
    expect(vaultScope({ sessionId: 'conv-1', requestId: 'req_1' })).toBe('s:conv-1');
    expect(vaultScope({ requestId: 'req_1' })).toBe('r:req_1');
  });
});

describe('restoring', () => {
  it('restore mode: content and tool-call arguments get the values back, counted by type', async () => {
    const { guard } = setup();
    const { request: out, session } = await protect(
      guard,
      request('call +91 98765 43210, mail a@b.in'),
    );
    const [phone, email] = tokensIn(userTexts(out)[0]!);
    const restored = await restoreCompletion(
      completion(`Calling ${phone} and ${phone}; mail ${email}`, `{"phone":"${phone}"}`),
      session,
    );
    const message = restored.choices[0]!.message;
    expect(message.content).toBe('Calling +91 98765 43210 and +91 98765 43210; mail a@b.in');
    expect(JSON.parse(message.tool_calls![0]!.function.arguments)).toEqual({
      phone: '+91 98765 43210',
    });
    expect(session.restored).toEqual({ PHONE: 3, EMAIL: 1 });
    expect(session.restoredTotal).toBe(4);
  });

  it('tokenize_only: values are stored, but the response keeps its tokens', async () => {
    const { guard, backend } = setup();
    const {
      request: out,
      session,
      report,
    } = await protect(guard, request('call 9876543210'), policy('tokenize_only'));
    const token = tokensIn(userTexts(out)[0]!)[0]!;
    expect(report).toMatchObject({ vault: 'stored', applied: 'tokens' });
    expect(backend.entries.size).toBe(1);
    expect(session.enabled).toBe(false);
    expect(
      (await restoreCompletion(completion(`ok ${token}`), session)).choices[0]!.message.content,
    ).toBe(`ok ${token}`);
  });

  it('unknown tokens and look-alikes stay as they are', async () => {
    const { guard } = setup();
    const { session } = await protect(guard, request('call 9876543210'));
    const text = 'x [PHONE_0000000000] [PHONE_REDACTED] [PHONE_a7f3] y';
    expect(await session.restore(text)).toBe(text);
    expect(session.restoredTotal).toBe(0);
  });

  it('a conversation can restore a token sent by the client, from the vault, in its own scope only', async () => {
    const { guard } = setup();
    const first = await protect(guard, request('call 9876543210'), policy(), 's:conv-9');
    const token = tokensIn(userTexts(first.request)[0]!)[0]!;
    // Next turn: the client sends the token itself (no PII in this request).
    const same = await protect(guard, request(`about ${token}`), policy(), 's:conv-9');
    expect(await same.session.restore(`it is ${token}`)).toBe('it is 9876543210');
    const otherScope = await protect(guard, request(`about ${token}`), policy(), 's:conv-10');
    expect(await otherScope.session.restore(`it is ${token}`)).toBe(`it is ${token}`);
    const otherTeam = await protect(
      guard,
      request(`about ${token}`),
      policy(),
      's:conv-9',
      OTHER_TEAM,
    );
    expect(await otherTeam.session.restore(`it is ${token}`)).toBe(`it is ${token}`);
  });

  it('a vault that fails on read leaves tokens in place (nothing leaks, nothing breaks)', async () => {
    const { guard, backend } = setup();
    const first = await protect(guard, request('call 9876543210'), policy(), 's:c1');
    const token = tokensIn(userTexts(first.request)[0]!)[0]!;
    const next = await protect(guard, request('hello'), policy(), 's:c1');
    backend.failing = true;
    expect(await next.session.restore(token)).toBe(token);
  });
});
