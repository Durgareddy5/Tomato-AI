/**
 * Fixed log-scale latency histogram (§10.4).
 *
 * Why: a p95 can't be averaged. The mean of per-minute p95s is not the
 * hourly p95. Histograms with FIXED buckets add up exactly, so the trace
 * worker stores one per minute (metrics_rollup_1m) and the analytics API
 * merges any window's buckets and reads p50/p95/p99 from the sum.
 *
 * Buckets (bucket i holds values in [lower(i), lower(i + 1))):
 * - bucket 0:            [0, 0.25 ms)
 * - bucket i, 1..162:    [0.25 · g^(i-1), 0.25 · g^i) ms, g = 2^(1/8)
 * - bucket 163 (last):   [0.25 · g^162 ≈ 311.8 s, ∞)
 *
 * Accuracy: each bucket is g - 1 ≈ 9.05% wider than its lower bound. A
 * quantile is reported inside the bucket that holds the exact value, so the
 * error is below 9.05% for any value from 0.25 ms to ~312 s, whatever the
 * window or the number of requests.
 *
 * The bucket layout is part of the stored data: changing it would make old
 * rollup rows unreadable. A new layout needs new columns, not an edit here.
 */
export const HISTOGRAM_MIN_MS = 0.25;
export const HISTOGRAM_GROWTH = 2 ** (1 / 8);
export const HISTOGRAM_BUCKETS = 164;

/** lower[i] = the smallest value in bucket i. */
const LOWER: readonly number[] = Array.from({ length: HISTOGRAM_BUCKETS }, (_, i) =>
  i === 0 ? 0 : HISTOGRAM_MIN_MS * HISTOGRAM_GROWTH ** (i - 1),
);

export const bucketLowerBound = (i: number): number => LOWER[i]!;

/** The upper bound of bucket i (Infinity for the last). */
export const bucketUpperBound = (i: number): number =>
  i + 1 < HISTOGRAM_BUCKETS ? LOWER[i + 1]! : Infinity;

/** The bucket a duration falls in. Negative or NaN durations count as 0 ms. */
export function bucketOf(ms: number): number {
  if (!(ms >= HISTOGRAM_MIN_MS)) return 0;
  if (ms === Infinity) return HISTOGRAM_BUCKETS - 1;
  // Estimate with log2, then correct against the table, so floating-point
  // rounding at an exact boundary can't put a value one bucket off.
  let i = Math.min(HISTOGRAM_BUCKETS - 1, Math.floor(Math.log2(ms / HISTOGRAM_MIN_MS) * 8) + 1);
  while (i + 1 < HISTOGRAM_BUCKETS && ms >= LOWER[i + 1]!) i += 1;
  while (i > 1 && ms < LOWER[i]!) i -= 1;
  return i;
}

export const emptyHistogram = (): number[] => new Array<number>(HISTOGRAM_BUCKETS).fill(0);

/** Adds one observation in place. */
export function recordLatency(histogram: number[], ms: number): void {
  histogram[bucketOf(ms)]! += 1;
}

/** Element-wise sum (a new array). */
export function mergeHistograms(a: readonly number[], b: readonly number[]): number[] {
  if (a.length !== HISTOGRAM_BUCKETS || b.length !== HISTOGRAM_BUCKETS) {
    throw new Error(`a histogram has ${HISTOGRAM_BUCKETS} buckets`);
  }
  return a.map((count, i) => count + b[i]!);
}

/**
 * The q-quantile (0 < q ≤ 1; p95 = 0.95), or null for an empty histogram.
 *
 * Nearest rank: the exact answer is the ⌈q·N⌉-th smallest value, which lies
 * in the first bucket whose cumulative count reaches q·N. Within that bucket
 * we interpolate linearly by rank (as Prometheus' histogram_quantile does).
 * The open last bucket has no upper bound, so it reports its lower bound.
 */
export function histogramQuantile(histogram: readonly number[], q: number): number | null {
  if (!(q > 0 && q <= 1)) throw new Error('q must be in (0, 1]');
  if (histogram.length !== HISTOGRAM_BUCKETS) {
    throw new Error(`a histogram has ${HISTOGRAM_BUCKETS} buckets`);
  }
  const total = histogram.reduce((sum, count) => sum + count, 0);
  if (total === 0) return null;

  const rank = Math.ceil(q * total);
  let before = 0;
  for (let i = 0; i < HISTOGRAM_BUCKETS; i++) {
    const count = histogram[i]!;
    if (count > 0 && before + count >= rank) {
      if (i === HISTOGRAM_BUCKETS - 1) return LOWER[i]!;
      const lower = LOWER[i]!;
      const upper = LOWER[i + 1]!;
      return lower + (upper - lower) * ((rank - before) / count);
    }
    before += count;
  }
  return null; // unreachable: rank <= total
}
