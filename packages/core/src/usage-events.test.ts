import { describe, expect, it } from 'vitest';
import { encodeUsageEvent, parseUsageEvent, type UsageEvent } from './usage-events';

// Fixed, made-up UUIDs (v7 layout) that differ only in the last byte. Built
// by a helper so no long literal sits next to a "key" name: secret scanners
// (Gitleaks generic-api-key) flag that pattern even for fake ids.
const fakeUuid = (lastByte: string) => `0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a${lastByte}`;
const TEAM = fakeUuid('6b');
const API_KEY_ID = fakeUuid('6c');
const PRICE = fakeUuid('6d');
const AT = 1_766_400_000_000;

const settle: UsageEvent = {
  v: 1,
  type: 'settle',
  requestId: 'req_0193f1b27c4a7e219a3b1c2d3e4f5a6b',
  teamId: TEAM,
  keyId: API_KEY_ID,
  atMs: AT + 900,
  requestAtMs: AT,
  reserved: true,
  microInr: '2669',
  tokens: 123,
  charge: {
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    pricingId: PRICE,
    usdInrRate: '92.3532',
    promptTokens: 81,
    cachedTokens: 0,
    completionTokens: 42,
    reasoningTokens: 27,
    costUsd: '0.000028890000',
    costInr: '0.0026680839480000',
    estimated: false,
  },
};

describe('usage events', () => {
  it('round-trip through JSON unchanged', () => {
    const events: UsageEvent[] = [
      settle,
      {
        v: 1,
        type: 'reserve',
        requestId: 'r1',
        teamId: TEAM,
        keyId: API_KEY_ID,
        atMs: AT,
        microInr: '1000000',
        tokens: 4352,
        expiresAtMs: AT + 1,
      },
      { v: 1, type: 'expire', requestId: 'r1', teamId: TEAM, atMs: AT },
      { ...settle, charge: undefined, microInr: '0', tokens: 0 },
    ];
    for (const e of events) expect(parseUsageEvent(encodeUsageEvent(e))).toEqual(e);
  });

  it.each([
    ['not JSON', '{'],
    ['unknown type', JSON.stringify({ ...settle, type: 'refund' })],
    ['another version', JSON.stringify({ ...settle, v: 2 })],
    ['team id is not a UUID', JSON.stringify({ ...settle, teamId: 'team-1' })],
    ['amount as a number (would lose precision)', JSON.stringify({ ...settle, microInr: 2669 })],
    ['negative amount', JSON.stringify({ ...settle, microInr: '-1' })],
    [
      'cached > prompt',
      JSON.stringify({ ...settle, charge: { ...settle.charge, cachedTokens: 82 } }),
    ],
    [
      'reasoning > completion',
      JSON.stringify({ ...settle, charge: { ...settle.charge, reasoningTokens: 43 } }),
    ],
    ['fractional tokens', JSON.stringify({ ...settle, tokens: 1.5 })],
  ])('reject: %s', (_, raw) => {
    expect(parseUsageEvent(raw)).toBeUndefined();
  });
});
