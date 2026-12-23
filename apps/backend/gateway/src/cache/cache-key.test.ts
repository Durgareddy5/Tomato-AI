import type { EffectiveCacheRule } from '@tomato/core';
import type { ChatRequest } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import {
  cacheabilityOf,
  cacheKeysOf,
  canonicalJson,
  type CacheCheckInput,
  type CacheKeyInput,
} from './cache-key';

const TEAM_RULE: EffectiveCacheRule = {
  scope: 'team',
  threshold: 0.95,
  ttlSeconds: 3600,
  source: 'route',
};
const input = (o: Partial<CacheCheckInput> = {}): CacheCheckInput => ({
  rule: TEAM_RULE,
  teamEnabled: true,
  clientOptOut: false,
  userId: undefined,
  piiFound: false,
  ...o,
});
const req = (o: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'auto',
  temperature: 0,
  messages: [{ role: 'user', content: 'What are your delivery hours?' }],
  ...o,
});

describe('cacheabilityOf', () => {
  it('accepts a plain, low-temperature question on a cached route', () => {
    expect(cacheabilityOf(req(), input())).toEqual({
      cacheable: true,
      query: 'What are your delivery hours?',
    });
  });

  it('caches a request that sends no temperature (the team rule is the opt-in), or 0.3', () => {
    expect(cacheabilityOf(req({ temperature: undefined }), input()).cacheable).toBe(true);
    expect(cacheabilityOf(req({ temperature: 0.3 }), input()).cacheable).toBe(true);
    // No rule: still never cached, whatever the temperature.
    expect(
      cacheabilityOf(
        req({ temperature: undefined }),
        input({ rule: { ...TEAM_RULE, scope: 'none' } }),
      ),
    ).toEqual({ cacheable: false, reason: 'not_enabled' });
  });

  it.each<[string, Partial<ChatRequest>, Partial<CacheCheckInput>]>([
    ['not_enabled', {}, { rule: { ...TEAM_RULE, scope: 'none' } }],
    ['team_disabled', {}, { teamEnabled: false }],
    ['client_no_cache', {}, { clientOptOut: true }],
    ['temperature', { temperature: 0.7 }, {}],
    ['temperature', { temperature: 0.31 }, {}],
    [
      'tools',
      { tools: [{ type: 'function', function: { name: 'f', parameters: {} } }] } as never,
      {},
    ],
    ['tools', { tool_choice: 'none' } as never, {}],
    ['last_not_user', { messages: [{ role: 'system', content: 'hi' }] }, {}],
    ['empty', { messages: [{ role: 'user', content: '   ' }] }, {}],
    ['empty', { messages: [{ role: 'user', content: '???' }] }, {}],
    ['too_long', { messages: [{ role: 'user', content: 'a '.repeat(2001) }] }, {}],
    ['no_user', {}, { rule: { ...TEAM_RULE, scope: 'user' } }],
    ['pii', {}, { piiFound: true }],
    ['entities', { messages: [{ role: 'user', content: 'Where is order TMT-1042?' }] }, {}],
    ['personal', { messages: [{ role: 'user', content: 'Where is my order?' }] }, {}],
  ])('bypass: %s', (reason, r, i) => {
    expect(cacheabilityOf(req(r), input(i))).toEqual({ cacheable: false, reason });
  });

  it('checks earlier messages too: a refund conversation never shares an answer', () => {
    const r = req({
      messages: [
        { role: 'user', content: 'Order TMT-1042 arrived broken' },
        { role: 'assistant', content: 'Sorry to hear that.' },
        { role: 'user', content: 'How long does a refund take?' },
      ],
    });
    expect(cacheabilityOf(r, input())).toEqual({ cacheable: false, reason: 'entities' });
  });

  it('refuses a conversation that already used tools', () => {
    const r = req({
      messages: [
        { role: 'user', content: 'What is the weather like' },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'w', arguments: '{}' } }],
        },
        { role: 'tool', tool_call_id: 'c1', content: 'sunny' },
        { role: 'user', content: 'And what about the evening hours' },
      ],
    } as never);
    expect(cacheabilityOf(r, input())).toEqual({ cacheable: false, reason: 'tools' });
  });

  it('accepts user scope with an end-user id', () => {
    const rule = { ...TEAM_RULE, scope: 'user' as const };
    expect(cacheabilityOf(req(), input({ rule, userId: 'u-1' })).cacheable).toBe(true);
  });
});

const ENTRIES = [{ provider: 'groq', model: 'openai/gpt-oss-20b', role: 'primary', weight: 100 }];

describe('cacheKeysOf', () => {
  const base: CacheKeyInput = {
    teamId: 'team-a',
    scope: 'team',
    userId: undefined,
    teamVersion: 'v1',
    policy: { id: 'p1', updatedAt: '1798000000000000', entries: ENTRIES },
    promptVersion: null,
  };
  const keys = (r: Partial<ChatRequest> = {}, k: Partial<CacheKeyInput> = {}, q?: string) => {
    const request = req(r);
    const query = q ?? String(request.messages.at(-1)!.content);
    return cacheKeysOf(request, query, { ...base, ...k });
  };

  it('is stable, and the same for a differently written question', () => {
    const a = keys();
    const b = keys({ messages: [{ role: 'user', content: '  what are your DELIVERY hours ' }] });
    expect(a.fingerprint.length).toBe(32);
    expect(b.fingerprint.equals(a.fingerprint)).toBe(true);
    expect(b.exactKey.equals(a.exactKey)).toBe(true);
    expect(a.normalized).toBe('what are your delivery hours');
  });

  it('does not depend on temperature, seed, output cap or streaming', () => {
    const a = keys();
    const b = keys({ temperature: 0.2, seed: 7, max_tokens: 50, stream: true } as never);
    expect(b.exactKey.equals(a.exactKey)).toBe(true);
  });

  it.each<[string, Partial<ChatRequest>, Partial<CacheKeyInput>]>([
    ['team', {}, { teamId: 'team-b' }],
    ['team policy version', {}, { teamVersion: 'v2' }],
    [
      'routing policy',
      {},
      { policy: { id: 'p2', updatedAt: '1798000000000000', entries: ENTRIES } },
    ],
    // one microsecond later: a second change within the same millisecond
    [
      'routing policy version',
      {},
      { policy: { id: 'p1', updatedAt: '1798000000000001', entries: ENTRIES } },
    ],
    [
      'routing policy models',
      {},
      {
        policy: {
          id: 'p1',
          updatedAt: '1798000000000000',
          entries: [{ ...ENTRIES[0]!, model: 'qwen/qwen3.8-27b' }],
        },
      },
    ],
    ['prompt version', {}, { promptVersion: 'v3' }],
    ['model', { model: 'gpt-oss-20b' }, {}],
    ['top_p', { top_p: 0.5 }, {}],
    ['response_format', { response_format: { type: 'json_object' } }, {}],
    [
      'earlier messages',
      {
        messages: [
          { role: 'system', content: 'You are terse.' },
          { role: 'user', content: 'What are your delivery hours?' },
        ],
      },
      {},
    ],
  ])('changes with the %s', (_what, r, k) => {
    const a = keys();
    const b = keys(r, k, 'What are your delivery hours?');
    expect(b.fingerprint.equals(a.fingerprint)).toBe(false);
    expect(b.exactKey.equals(a.exactKey)).toBe(false);
  });

  it('separates end users in user scope, and never stores the id itself', () => {
    const u1 = keys({}, { scope: 'user', userId: 'u-1' });
    const u2 = keys({}, { scope: 'user', userId: 'u-2' });
    const team = keys();
    expect(u1.fingerprint.equals(u2.fingerprint)).toBe(false);
    expect(u1.fingerprint.equals(team.fingerprint)).toBe(false);
    expect(u1.userHash?.length).toBe(32);
    expect(u1.userHash?.toString('utf8')).not.toContain('u-1');
    expect(team.userHash).toBeUndefined();
  });

  it('gives the same user different hashes in different teams', () => {
    const a = keys({}, { scope: 'user', userId: 'u-1' });
    const b = keys({}, { scope: 'user', userId: 'u-1', teamId: 'team-b' });
    expect(a.userHash!.equals(b.userHash!)).toBe(false);
  });
});

describe('canonicalJson', () => {
  it('sorts keys at every level, keeps array order, drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [2, 1], c: undefined, e: null } })).toBe(
      '{"a":{"d":[2,1],"e":null},"b":1}',
    );
  });
});
