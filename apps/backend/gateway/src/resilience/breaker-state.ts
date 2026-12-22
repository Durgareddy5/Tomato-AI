/**
 * Circuit breaker rules (§6.8), one breaker per model. Pure functions: this
 * file is the specification. The Redis Lua script (breaker-store.ts) applies
 * exactly the same rules atomically, and one shared test suite runs against
 * both, so they cannot drift apart.
 *
 *   CLOSED --(>= 10 requests in 30 s with >= 50% failed, OR 5 failures in a row)--> OPEN
 *   OPEN   --(cooldown elapsed: 30 s, doubling per failed probe, max 5 min)--> HALF-OPEN
 *   HALF-OPEN --(probe succeeds)--> CLOSED (cooldown back to 30 s)
 *   HALF-OPEN --(probe fails)-----> OPEN (cooldown doubled)
 *
 * Why two triggers: the error RATE ignores a few errors under heavy traffic
 * (0.5% errors must not cut off a healthy model), while the STREAK still
 * catches a dead model when traffic is too low to reach 10 requests.
 *
 * HALF-OPEN is never stored: it is OPEN whose cooldown has elapsed.
 * Only provider-health failures are recorded (5xx, timeout, network);
 * 429s use a cooldown instead, and chaos/client errors are never recorded.
 */
export const BREAKER = {
  windowMs: 30_000,
  minRequests: 10,
  errorRate: 0.5,
  consecutiveFailures: 5,
  baseCooldownMs: 30_000,
  maxCooldownMs: 300_000,
} as const;

export type BreakerState = 'closed' | 'open' | 'half_open';

export interface BreakerRecord {
  stored: 'closed' | 'open';
  openedAt: number;
  cooldownMs: number;
  /** Failures since the last success, while CLOSED. */
  streak: number;
  /** Outcomes inside the window while CLOSED. */
  events: Array<{ at: number; ok: boolean }>;
}

export const newBreaker = (): BreakerRecord => ({
  stored: 'closed',
  openedAt: 0,
  cooldownMs: BREAKER.baseCooldownMs,
  streak: 0,
  events: [],
});

export function effectiveState(b: BreakerRecord, now: number): BreakerState {
  if (b.stored === 'closed') return 'closed';
  return now >= b.openedAt + b.cooldownMs ? 'half_open' : 'open';
}

export interface Transition {
  from: BreakerState;
  to: BreakerState;
}

/** Applies one outcome; mutates `b`; returns the transition, if any. */
export function recordOutcome(b: BreakerRecord, ok: boolean, now: number): Transition | undefined {
  const state = effectiveState(b, now);

  if (state === 'open') return undefined; // late result of an older request: ignored

  if (state === 'half_open') {
    // This outcome is the probe's.
    if (ok) {
      Object.assign(b, newBreaker());
      return { from: 'half_open', to: 'closed' };
    }
    b.openedAt = now;
    b.cooldownMs = Math.min(b.cooldownMs * 2, BREAKER.maxCooldownMs);
    return { from: 'half_open', to: 'open' };
  }

  // CLOSED: sliding window of the last 30 s. An event exactly `windowMs` old is dropped.
  b.streak = ok ? 0 : b.streak + 1;
  b.events.push({ at: now, ok });
  b.events = b.events.filter((e) => e.at > now - BREAKER.windowMs);
  const total = b.events.length;
  const failures = b.events.filter((e) => !e.ok).length;
  if (
    b.streak >= BREAKER.consecutiveFailures ||
    (total >= BREAKER.minRequests && failures / total >= BREAKER.errorRate)
  ) {
    b.stored = 'open';
    b.openedAt = now;
    b.cooldownMs = BREAKER.baseCooldownMs;
    b.streak = 0;
    b.events = [];
    return { from: 'closed', to: 'open' };
  }
  return undefined;
}

/**
 * Opens the breaker at once, e.g. when the provider rejects OUR API key
 * (401/403): every model of that provider is unusable until it is fixed.
 */
export function forceOpen(b: BreakerRecord, now: number): Transition | undefined {
  const from = effectiveState(b, now);
  if (from === 'open') return undefined;
  b.stored = 'open';
  b.openedAt = now;
  b.cooldownMs = Math.max(b.cooldownMs, BREAKER.baseCooldownMs);
  b.streak = 0;
  b.events = [];
  return { from, to: 'open' };
}
