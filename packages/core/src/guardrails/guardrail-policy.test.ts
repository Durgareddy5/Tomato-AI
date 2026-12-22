import { describe, expect, it } from 'vitest';
import { DEFAULT_GUARDRAILS, isPiiMode, PII_MODES, PII_TTL_SECONDS } from './guardrail-policy';

describe('guardrail policy', () => {
  it('defaults match the table defaults (008_guardrails.sql)', () => {
    expect(DEFAULT_GUARDRAILS).toEqual({
      piiMode: 'restore',
      piiTtlSeconds: 86_400,
      storePrompts: true,
      blockedTopics: [],
    });
    expect(PII_TTL_SECONDS).toEqual({ default: 86_400, min: 60, max: 604_800 });
  });

  it('the shared default cannot be changed by accident', () => {
    expect(Object.isFrozen(DEFAULT_GUARDRAILS)).toBe(true);
    expect(Object.isFrozen(DEFAULT_GUARDRAILS.blockedTopics)).toBe(true);
  });

  it('isPiiMode accepts exactly the three modes', () => {
    for (const mode of PII_MODES) expect(isPiiMode(mode)).toBe(true);
    for (const bad of ['off', 'RESTORE', '', null, undefined, 1])
      expect(isPiiMode(bad)).toBe(false);
  });
});
