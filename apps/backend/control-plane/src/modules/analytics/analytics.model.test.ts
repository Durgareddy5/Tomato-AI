import { emptyHistogram, recordLatency } from '@tomato/core';
import { describe, expect, it } from 'vitest';
import {
  decodeCursor,
  dimension,
  encodeCursor,
  NO_TEAM,
  percentiles,
  ratio,
  seriesRange,
  toMetrics,
  windowRange,
  type RollupSums,
} from './analytics.model';

const NOW = Date.parse('2026-12-22T10:37:42.500Z');

describe('time windows', () => {
  it('end now and start on a whole minute, so rollups cover exactly the span', () => {
    const r = windowRange('15m', NOW);
    expect(r.from.toISOString()).toBe('2026-12-22T10:22:00.000Z');
    expect(r.to.toISOString()).toBe('2026-12-22T10:37:42.500Z');
    expect(windowRange('7d', NOW).from.toISOString()).toBe('2026-12-15T10:37:00.000Z');
  });

  it('series start on a bucket boundary: 1 min up to 1 h, 15 min for 24 h, 1 h for 7 d', () => {
    expect(seriesRange('1h', NOW)).toMatchObject({ bucketMs: 60_000 });
    const day = seriesRange('24h', NOW);
    expect(day.bucketMs).toBe(900_000);
    expect(day.from.toISOString()).toBe('2026-12-21T10:30:00.000Z');
    const week = seriesRange('7d', NOW);
    expect(week.bucketMs).toBe(3_600_000);
    expect(week.from.toISOString()).toBe('2026-12-15T10:00:00.000Z');
  });
});

const sums = (over: Partial<RollupSums> = {}): RollupSums => ({
  requests: '0',
  successes: '0',
  errors_4xx: '0',
  errors_429: '0',
  errors_5xx: '0',
  client_aborted: '0',
  fallbacks: '0',
  streams: '0',
  usage_estimated: '0',
  prompt_tokens: '0',
  completion_tokens: '0',
  latency_sum_ms: null,
  cache_hits: '0',
  cache_misses: '0',
  latency_hist: null,
  ttft_hist: null,
  overhead_hist: null,
  ...over,
});

describe('metrics', () => {
  it('no traffic: zero counts and null rates and percentiles (never NaN, never 0 ms)', () => {
    const m = toMetrics({
      ...sums(),
      requests: null as unknown as string, // sum() over no rows is NULL
    });
    expect(m).toMatchObject({
      requests: 0,
      error_rate: null,
      fallback_rate: null,
      latency_ms: { avg: null, p50: null, p95: null, p99: null },
      ttft_ms: { p50: null, p95: null, p99: null },
    });
  });

  it('rates: errors over all requests (aborts excluded), 5xx alone, fallbacks', () => {
    const m = toMetrics(
      sums({
        requests: '200',
        successes: '170',
        errors_4xx: '10',
        errors_429: '6',
        errors_5xx: '4',
        client_aborted: '10',
        fallbacks: '25',
        latency_sum_ms: 34_000,
      }),
    );
    expect(m.error_rate).toBe(0.1); // (10 + 6 + 4) / 200
    expect(m.server_error_rate).toBe(0.02);
    expect(m.fallback_rate).toBe(0.125);
    expect(m.errors).toEqual({
      client_4xx: 10,
      rate_limited_429: 6,
      server_5xx: 4,
      client_aborted: 10,
    });
    expect(m.latency_ms.avg).toBe(200); // over the 170 successes
  });

  it('cache hit rate: hits over hits + misses; null without cacheable traffic', () => {
    expect(toMetrics(sums({ requests: '10', cache_hits: '3', cache_misses: '1' })).cache).toEqual({
      hits: 3,
      misses: 1,
      hit_rate: 0.75,
    });
    expect(toMetrics(sums({ requests: '10' })).cache).toEqual({
      hits: 0,
      misses: 0,
      hit_rate: null,
    });
  });

  it('percentiles come from the merged histogram, within its 9.05% error', () => {
    const h = emptyHistogram();
    for (let ms = 1; ms <= 1000; ms++) recordLatency(h, ms);
    const p = percentiles(h);
    for (const [q, exact] of [
      [p.p50!, 500],
      [p.p95!, 950],
      [p.p99!, 990],
    ] as const) {
      expect(Math.abs(q - exact) / exact).toBeLessThan(0.0905);
    }
    expect(percentiles([1, 2, 3])).toEqual({ p50: null, p95: null, p99: null }); // wrong layout
  });

  it('ratio is rounded to 4 decimals and null for nothing', () => {
    expect(ratio(1, 3)).toBe(0.3333);
    expect(ratio(0, 0)).toBeNull();
  });

  it("'' and the nil team are shown as null", () => {
    expect(dimension('')).toBeNull();
    expect(dimension(NO_TEAM)).toBeNull();
    expect(dimension(null)).toBeNull();
    expect(dimension('groq')).toBe('groq');
  });
});

describe('trace cursors', () => {
  it('round-trip', () => {
    const c = { createdAt: new Date('2026-12-22T10:00:00.123Z'), requestId: 'req_abc' };
    expect(decodeCursor(encodeCursor(c))).toEqual(c);
  });

  it('anything that is not one of ours is a 400, never a database error', () => {
    const bad = [
      'not-base64-json',
      Buffer.from('{"a":1}').toString('base64url'),
      Buffer.from('["yesterday","req_a"]').toString('base64url'),
      Buffer.from('["2026-12-22T10:00:00Z","req_a"]').toString('base64url'), // not our ISO form
      Buffer.from(JSON.stringify(['2026-12-22T10:00:00.000Z', ''])).toString('base64url'),
      Buffer.from(JSON.stringify(['2026-12-22T10:00:00.000Z', 'x'.repeat(129)])).toString(
        'base64url',
      ),
    ];
    for (const text of bad) {
      expect(() => decodeCursor(text)).toThrow(expect.objectContaining({ status: 400 }));
    }
  });
});
