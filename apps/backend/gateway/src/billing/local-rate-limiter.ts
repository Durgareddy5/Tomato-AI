import { RATE_WINDOW_MS, type RateLimitState } from './budget-store';

/** Past this many keys, windows that have emptied are dropped (bounds memory). */
const SWEEP_ABOVE_KEYS = 10_000;

/**
 * Per-key RPM inside one gateway process, used only while Redis is down
 * (§7.1). The same sliding 60 s window as the Redis script, but each
 * replica can only count its own requests, so it grants a key its share:
 * floor(rpm / replicas), and at least 1. With N replicas behind the load
 * balancer the cluster then stays within the key's RPM (if rpm < replicas,
 * the "at least 1" lets it reach `replicas` per minute: documented trade-off).
 */
export class LocalRateLimiter {
  private readonly windows = new Map<string, number[]>();

  constructor(
    private readonly replicas: number,
    private readonly now: () => number = Date.now,
  ) {
    if (!Number.isInteger(replicas) || replicas < 1) {
      throw new Error(`replicas must be a positive integer, got ${replicas}`);
    }
  }

  /** What this replica may grant a key with `rpm` on its own. */
  shareOf(rpm: number): number {
    return Math.max(1, Math.floor(rpm / this.replicas));
  }

  /** Counts the request if it fits; a refused request does not use a slot. */
  hit(keyId: string, rpm: number): { allowed: boolean; rateLimit: RateLimitState } {
    const now = this.now();
    const limit = this.shareOf(rpm);
    if (this.windows.size > SWEEP_ABOVE_KEYS) this.sweep(now);
    const window = (this.windows.get(keyId) ?? []).filter((t) => t > now - RATE_WINDOW_MS);
    const allowed = window.length < limit;
    if (allowed) window.push(now);
    this.windows.set(keyId, window);
    return {
      allowed,
      rateLimit: {
        limit,
        remaining: Math.max(0, limit - window.length),
        resetMs: window.length > 0 ? Math.max(0, window[0]! + RATE_WINDOW_MS - now) : 0,
      },
    };
  }

  /** Number of keys tracked (for tests). */
  get size(): number {
    return this.windows.size;
  }

  private sweep(now: number) {
    for (const [key, window] of this.windows) {
      if (!window.some((t) => t > now - RATE_WINDOW_MS)) this.windows.delete(key);
    }
  }
}
