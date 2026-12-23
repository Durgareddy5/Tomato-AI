import { describe, expect, it } from 'vitest';
import {
  ELIGIBILITY_TOKEN_TTL_MS,
  EligibilityTokens,
  type EligibilityClaim,
} from './eligibility-token';

// Test-only secrets, built by repetition: no high-entropy literal for secret scanners.
const SECRET = 'test-secret-'.repeat(4);
const OTHER_SECRET = 'other-secret-'.repeat(4);
const NOW = 1_766_400_000_000;

const claim: EligibilityClaim = {
  orderId: 'TMT-20001',
  customerId: '0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a6b',
  amountInr: '449.00',
  action: 'refund',
};

/** The token with its payload JSON changed (and the old signature kept). */
function tamper(token: string, change: (p: Record<string, unknown>) => void): string {
  const [v, payload, mac] = token.split('.') as [string, string, string];
  const p = JSON.parse(Buffer.from(payload, 'base64url').toString()) as Record<string, unknown>;
  change(p);
  return `${v}.${Buffer.from(JSON.stringify(p)).toString('base64url')}.${mac}`;
}

describe('eligibility tokens', () => {
  const tokens = new EligibilityTokens(SECRET);

  it('verifies what it signed, until it expires', () => {
    const token = tokens.sign(claim, NOW);
    expect(tokens.verify(token, NOW + 1_000)).toEqual({ ok: true, claim });
    expect(tokens.verify(token, NOW + ELIGIBILITY_TOKEN_TTL_MS)).toEqual({
      ok: false,
      reason: 'expired',
    });
  });

  it('rejects any change to the order, customer, amount, action or expiry', () => {
    const token = tokens.sign(claim, NOW);
    for (const change of [
      (p: Record<string, unknown>) => (p.o = 'TMT-20004'),
      (p: Record<string, unknown>) => (p.c = '0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a6c'),
      (p: Record<string, unknown>) => (p.a = '25000.00'),
      (p: Record<string, unknown>) => (p.k = 'cancel_and_refund'),
      (p: Record<string, unknown>) => (p.x = NOW + 10 * ELIGIBILITY_TOKEN_TTL_MS),
    ]) {
      expect(tokens.verify(tamper(token, change), NOW)).toEqual({
        ok: false,
        reason: 'bad_signature',
      });
    }
  });

  it('rejects a token signed with another secret', () => {
    const forged = new EligibilityTokens(OTHER_SECRET).sign(claim, NOW);
    expect(tokens.verify(forged, NOW)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it.each(['', 'eligible', 'v1.abc', 'v2.abc.def', 'v1..sig', 'v1.e30.'])(
    'rejects malformed "%s"',
    (bad) => {
      expect(tokens.verify(bad, NOW)).toMatchObject({ ok: false });
    },
  );

  it('refuses a short secret', () => {
    expect(() => new EligibilityTokens('short')).toThrow(/32 characters/);
  });
});
