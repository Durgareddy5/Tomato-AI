import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { ModelSpec } from '@tomato/providers';

/**
 * Rolling p50 latency per model for the `fastest` strategy (§6.1), and p95
 * for trace preview sampling ("slow" requests, §10.5).
 *
 * - Writes: after a successful attempt, off the hot path (never awaited):
 *   LPUSH + LTRIM keeps the latest 200 samples per model and kind.
 * - Reads: every 5 s each gateway reads all lists in one pipeline and
 *   computes medians into memory. The router reads memory only: 0 ms.
 * - Kinds: `ttft` (time to first token) for streams, `total` for
 *   non-streaming calls; the router uses the kind that matches the request.
 * - Chaos and failed attempts are never recorded (§6.7 isolation).
 * - If Redis is down, the last computed medians stay in use.
 */
export type LatencyKind = 'ttft' | 'total';
const MAX_SAMPLES = 200;
const SAMPLE_TTL_MS = 60 * 60 * 1000;

const keyOf = (spec: { provider: string; id: string }, kind: LatencyKind) =>
  `lat:${spec.provider}:${spec.id}:${kind}`;

export function median(values: number[]): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Nearest-rank percentile (p in 0..100); undefined for no values. */
export function percentile(values: number[], p: number): number | undefined {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length, Math.max(1, rank)) - 1];
}

export class LatencyStats {
  private p50s = new Map<string, number>();
  private p95s = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly redis: Redis,
    private readonly models: () => ModelSpec[],
    private readonly logger?: Logger,
  ) {}

  p50(spec: ModelSpec, kind: LatencyKind): number | undefined {
    return this.p50s.get(keyOf(spec, kind));
  }

  p95(spec: { provider: string; id: string }, kind: LatencyKind): number | undefined {
    return this.p95s.get(keyOf(spec, kind));
  }

  record(spec: ModelSpec, kind: LatencyKind, ms: number): void {
    const key = keyOf(spec, kind);
    this.redis
      .multi()
      .lpush(key, Math.round(ms))
      .ltrim(key, 0, MAX_SAMPLES - 1)
      .pexpire(key, SAMPLE_TTL_MS)
      .exec()
      .catch((error: unknown) => this.logger?.debug({ err: error }, 'latency sample not stored'));
  }

  async refresh(): Promise<void> {
    const keys = this.models().flatMap((m) => [keyOf(m, 'ttft'), keyOf(m, 'total')]);
    if (keys.length === 0) return;
    const pipeline = this.redis.pipeline();
    for (const key of keys) pipeline.lrange(key, 0, -1);
    const results = await pipeline.exec();
    const next = new Map<string, number>();
    const next95 = new Map<string, number>();
    keys.forEach((key, i) => {
      const values = (results?.[i]?.[1] as string[] | undefined)?.map(Number) ?? [];
      const m = median(values);
      if (m !== undefined) next.set(key, m);
      const p = percentile(values, 95);
      if (p !== undefined) next95.set(key, p);
    });
    this.p50s = next;
    this.p95s = next95;
  }

  start(intervalMs = 5_000): void {
    const tick = () =>
      this.refresh().catch((error: unknown) =>
        this.logger?.warn({ err: error }, 'latency refresh failed; keeping last values'),
      );
    void tick();
    this.timer = setInterval(tick, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }
}
