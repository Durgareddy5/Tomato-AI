import { describe, expect, it } from 'vitest';
import {
  bucketLowerBound,
  bucketOf,
  bucketUpperBound,
  emptyHistogram,
  HISTOGRAM_BUCKETS,
  HISTOGRAM_GROWTH,
  histogramQuantile,
  mergeHistograms,
  recordLatency,
} from './latency-histogram';

/** Deterministic PRNG (mulberry32): the same samples on every run. */
function random(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Log-normal latencies: the shape real request latencies have (a long right tail). */
function logNormal(seed: number, medianMs: number, sigma: number, n: number): number[] {
  const rand = random(seed);
  return Array.from({ length: n }, () => {
    const z = Math.sqrt(-2 * Math.log(1 - rand())) * Math.cos(2 * Math.PI * rand());
    return medianMs * Math.exp(sigma * z);
  });
}

/** The exact nearest-rank quantile: the ⌈q·N⌉-th smallest value. */
const exactQuantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.ceil(q * values.length) - 1]!;

const histogramOf = (values: number[]) => {
  const h = emptyHistogram();
  for (const v of values) recordLatency(h, v);
  return h;
};

describe('latency histogram layout', () => {
  it('164 buckets from 0.25 ms, each 2^(1/8) wider, the last open from ~312 s', () => {
    expect(HISTOGRAM_BUCKETS).toBe(164);
    expect(bucketLowerBound(0)).toBe(0);
    expect(bucketLowerBound(1)).toBe(0.25);
    expect(bucketLowerBound(9) / bucketLowerBound(1)).toBeCloseTo(2, 12); // 8 buckets = x2
    expect(bucketLowerBound(163)).toBeGreaterThan(311_000);
    expect(bucketLowerBound(163)).toBeLessThan(312_500);
    expect(bucketUpperBound(163)).toBe(Infinity);
  });

  it('every boundary value lands in its own bucket, and the value just below it in the previous one', () => {
    for (let i = 1; i < HISTOGRAM_BUCKETS; i++) {
      const lower = bucketLowerBound(i);
      expect(bucketOf(lower)).toBe(i);
      expect(bucketOf(lower * (1 - 1e-12))).toBe(i - 1);
    }
  });

  it('values below 0.25 ms, negative or NaN go to bucket 0; huge ones to the last', () => {
    expect([0, 0.1, -5, Number.NaN].map(bucketOf)).toEqual([0, 0, 0, 0]);
    expect([1e9, Infinity].map(bucketOf)).toEqual([163, 163]);
  });
});

describe('histogramQuantile', () => {
  it('is null for an empty histogram, and rejects q outside (0, 1]', () => {
    expect(histogramQuantile(emptyHistogram(), 0.95)).toBeNull();
    expect(() => histogramQuantile(emptyHistogram(), 0)).toThrow();
    expect(() => histogramQuantile(emptyHistogram(), 1.5)).toThrow();
    expect(() => histogramQuantile([1, 2, 3], 0.5)).toThrow();
  });

  it('a single observation: every quantile lies in its bucket', () => {
    const h = histogramOf([120]);
    const b = bucketOf(120);
    for (const q of [0.01, 0.5, 1]) {
      const v = histogramQuantile(h, q)!;
      expect(v).toBeGreaterThanOrEqual(bucketLowerBound(b));
      expect(v).toBeLessThanOrEqual(bucketUpperBound(b));
    }
  });

  it('the open last bucket reports its lower bound', () => {
    expect(histogramQuantile(histogramOf([400_000, 900_000]), 0.99)).toBe(bucketLowerBound(163));
  });

  // The guarantee the dashboard relies on: < 9.05 % from the exact value.
  it.each([
    ['gateway overhead', 1, 7, 0.6],
    ['provider latency', 2, 900, 0.8],
    ['time to first token', 3, 300, 1.2],
  ])('%s: p50..p100 within 9.05 %% of the exact nearest-rank value', (_, seed, median, sigma) => {
    const values = logNormal(seed, median, sigma, 20_000).map((v) => Math.max(v, 0.25));
    const h = histogramOf(values);
    for (const q of [0.5, 0.9, 0.95, 0.99, 0.999, 1]) {
      const exact = exactQuantile(values, q);
      const estimate = histogramQuantile(h, q)!;
      expect(Math.abs(estimate - exact) / exact).toBeLessThan(HISTOGRAM_GROWTH - 1);
    }
  });
});

describe('mergeHistograms', () => {
  it('merging per-minute histograms gives the histogram of all the values (so p95s add up correctly)', () => {
    const minute1 = logNormal(4, 50, 0.5, 3_000);
    const minute2 = logNormal(5, 400, 0.9, 500); // a slow minute
    const merged = mergeHistograms(histogramOf(minute1), histogramOf(minute2));
    expect(merged).toEqual(histogramOf([...minute1, ...minute2]));

    const all = [...minute1, ...minute2];
    const p95 = histogramQuantile(merged, 0.95)!;
    expect(Math.abs(p95 - exactQuantile(all, 0.95)) / exactQuantile(all, 0.95)).toBeLessThan(
      HISTOGRAM_GROWTH - 1,
    );
  });

  it('rejects histograms of another size', () => {
    expect(() => mergeHistograms([1], emptyHistogram())).toThrow();
  });
});
