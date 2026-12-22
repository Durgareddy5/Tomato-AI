import { describe, expect, it } from 'vitest';
import { LocalRateLimiter } from './local-rate-limiter';

describe('LocalRateLimiter (Redis down)', () => {
  it("grants each replica its share of the key's RPM, at least 1", () => {
    const limiter = new LocalRateLimiter(3);
    expect([60, 10, 3, 2, 1].map((rpm) => limiter.shareOf(rpm))).toEqual([20, 3, 1, 1, 1]);
  });

  it('a sliding 60 s window; refusals do not use a slot; keys are independent', () => {
    const clock = { now: 1_000_000 };
    const limiter = new LocalRateLimiter(2, () => clock.now);
    const hit = (key = 'k1') => limiter.hit(key, 4); // share = 2
    expect(hit()).toEqual({
      allowed: true,
      rateLimit: { limit: 2, remaining: 1, resetMs: 60_000 },
    });
    clock.now += 1000;
    expect(hit().rateLimit.remaining).toBe(0);
    clock.now += 1000;
    expect(hit()).toEqual({
      allowed: false,
      rateLimit: { limit: 2, remaining: 0, resetMs: 58_000 },
    });
    expect(hit().allowed).toBe(false);
    expect(hit('k2').allowed).toBe(true);
    clock.now = 1_060_000; // the first request leaves the window
    expect(hit().allowed).toBe(true);
    expect(hit().allowed).toBe(false);
  });

  it('drops keys whose window has emptied once it tracks many keys', () => {
    const clock = { now: 0 };
    const limiter = new LocalRateLimiter(1, () => clock.now);
    for (let i = 0; i <= 10_000; i++) limiter.hit(`k${i}`, 10);
    expect(limiter.size).toBe(10_001);
    clock.now = 61_000;
    limiter.hit('fresh', 10);
    expect(limiter.size).toBe(1);
  });

  it('refuses a replica count that is not a positive integer', () => {
    expect(() => new LocalRateLimiter(0)).toThrow(/positive integer/);
  });
});
