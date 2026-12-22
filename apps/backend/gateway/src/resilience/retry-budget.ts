/**
 * Retry budget per provider (§6.4): over a rolling 60 s window,
 *   allowed retries = floor + ratio × requests   (5 + 20%)
 *
 * - The floor keeps the single retry (§6.3) useful at low traffic, where
 *   20% of 1 request would be 0.2 retries.
 * - The ratio caps retries under heavy traffic, so an outage cannot turn
 *   every request into two requests (a retry storm).
 *
 * Per process, in memory: each gateway protects the providers from its own
 * traffic, no shared state needed. Counts live in 1-second buckets, so
 * memory is constant whatever the traffic.
 */
export const RETRY_BUDGET = { windowSeconds: 60, ratio: 0.2, floor: 5 } as const;

interface Bucket {
  second: number;
  requests: number;
  retries: number;
}

export class RetryBudget {
  private readonly perProvider = new Map<string, Bucket[]>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Count a first attempt to `provider` (not a retry). */
  recordRequest(provider: string): void {
    this.bucket(provider).requests++;
  }

  /** True (and counted) if a retry to `provider` fits in the budget. */
  tryRetry(provider: string): boolean {
    const { requests, retries } = this.totals(provider);
    if (retries + 1 > RETRY_BUDGET.floor + RETRY_BUDGET.ratio * requests) return false;
    this.bucket(provider).retries++;
    return true;
  }

  private buckets(provider: string): Bucket[] {
    const second = Math.floor(this.now() / 1000);
    const list = (this.perProvider.get(provider) ?? []).filter(
      (b) => b.second > second - RETRY_BUDGET.windowSeconds,
    );
    this.perProvider.set(provider, list);
    return list;
  }

  private bucket(provider: string): Bucket {
    const second = Math.floor(this.now() / 1000);
    const list = this.buckets(provider);
    let b = list.at(-1);
    if (!b || b.second !== second) {
      b = { second, requests: 0, retries: 0 };
      list.push(b);
    }
    return b;
  }

  private totals(provider: string) {
    return this.buckets(provider).reduce(
      (t, b) => ({ requests: t.requests + b.requests, retries: t.retries + b.retries }),
      { requests: 0, retries: 0 },
    );
  }
}
