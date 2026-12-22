import { Errors, HISTOGRAM_BUCKETS, histogramQuantile } from '@tomato/core';

/**
 * Pure rules of the analytics API (§10.6): time windows, metric math,
 * pagination cursors. No I/O, so each rule is unit-tested; the
 * repositories run the SQL.
 */

const MINUTE_MS = 60_000;

/** The dashboard's windows (§10.6). */
export const WINDOWS = {
  '15m': 15 * MINUTE_MS,
  '1h': 60 * MINUTE_MS,
  '24h': 24 * 60 * MINUTE_MS,
  '7d': 7 * 24 * 60 * MINUTE_MS,
} as const;
export type WindowName = keyof typeof WINDOWS;
export const WINDOW_NAMES = ['15m', '1h', '24h', '7d'] as const satisfies readonly WindowName[];

/** Time-series bucket per window: 15 to 168 points, enough for a chart, cheap to send. */
export const BUCKET_MS: Record<WindowName, number> = {
  '15m': MINUTE_MS,
  '1h': MINUTE_MS,
  '24h': 15 * MINUTE_MS,
  '7d': 60 * MINUTE_MS,
};

export interface TimeRange {
  window: WindowName;
  from: Date;
  to: Date;
}

/**
 * The window ending now. `from` is floored to the minute: rollups are per
 * minute, so every source (rollups, ledger, attempts) covers the same span,
 * the current partial minute included.
 */
export function windowRange(window: WindowName, nowMs: number): TimeRange {
  const from = Math.floor((nowMs - WINDOWS[window]) / MINUTE_MS) * MINUTE_MS;
  return { window, from: new Date(from), to: new Date(nowMs) };
}

/** Like windowRange, but `from` is floored to the bucket, so buckets line up with date_bin. */
export function seriesRange(window: WindowName, nowMs: number): TimeRange & { bucketMs: number } {
  const bucketMs = BUCKET_MS[window];
  const from = Math.floor((nowMs - WINDOWS[window]) / bucketMs) * bucketMs;
  return { window, from: new Date(from), to: new Date(nowMs), bucketMs };
}

export const windowDto = (r: TimeRange & { bucketMs?: number }) => ({
  name: r.window,
  from: r.from.toISOString(),
  to: r.to.toISOString(),
  ...(r.bucketMs !== undefined && { bucket_ms: r.bucketMs }),
});

// ---------------------------------------------------------------- metrics ---

/**
 * One group's sums over the rollups, as Postgres returns them: sum() of an
 * integer is a bigint and of a bigint a numeric, both sent as strings by
 * node-postgres; histograms are NULL when the group has no rows.
 */
export interface RollupSums {
  requests: string | number;
  successes: string | number;
  errors_4xx: string | number;
  errors_429: string | number;
  errors_5xx: string | number;
  client_aborted: string | number;
  fallbacks: string | number;
  streams: string | number;
  usage_estimated: string | number;
  prompt_tokens: string | number;
  completion_tokens: string | number;
  latency_sum_ms: string | number | null;
  cache_hits: string | number;
  cache_misses: string | number;
  latency_hist: number[] | null;
  ttft_hist: number[] | null;
  overhead_hist: number[] | null;
}

/** A count from Postgres; counts stay far below 2^53, so a number is exact. */
export const toCount = (v: string | number | null | undefined): number =>
  v === null || v === undefined ? 0 : Number(v);

/** part / whole, rounded to 4 decimals; null when there is nothing to divide (never NaN). */
export function ratio(part: number, whole: number): number | null {
  return whole > 0 ? Math.round((part / whole) * 10_000) / 10_000 : null;
}

const round1 = (v: number | null) => (v === null ? null : Math.round(v * 10) / 10);

/** p50/p95/p99 of a merged histogram, in ms (0.1 ms). null = no data, never 0. */
export function percentiles(histogram: readonly number[] | null) {
  if (!histogram || histogram.length !== HISTOGRAM_BUCKETS) {
    return { p50: null, p95: null, p99: null };
  }
  return {
    p50: round1(histogramQuantile(histogram, 0.5)),
    p95: round1(histogramQuantile(histogram, 0.95)),
    p99: round1(histogramQuantile(histogram, 0.99)),
  };
}

/**
 * The metrics of one group (§10.4, §10.6).
 * - error_rate: every failed request (4xx, 429, 5xx) over all requests;
 *   client aborts are neither ours nor an error, so they are not in it.
 * - server_error_rate: 5xx only, the final failures nothing could rescue.
 * - fallback_rate: requests served by another model than the plan's first.
 * - Latency, TTFT and overhead percentiles count successes only (the
 *   histograms do), and avg latency is over successes too.
 * - cache.hit_rate: hits over cacheable requests (hits + misses, §9.7);
 *   bypassed requests (not cacheable at all) are not in it.
 */
export function toMetrics(s: RollupSums) {
  const requests = toCount(s.requests);
  const successes = toCount(s.successes);
  const errors = {
    client_4xx: toCount(s.errors_4xx),
    rate_limited_429: toCount(s.errors_429),
    server_5xx: toCount(s.errors_5xx),
    client_aborted: toCount(s.client_aborted),
  };
  const fallbacks = toCount(s.fallbacks);
  const cacheHits = toCount(s.cache_hits);
  const cacheMisses = toCount(s.cache_misses);
  const latencySum = s.latency_sum_ms === null ? 0 : Number(s.latency_sum_ms);
  return {
    requests,
    successes,
    errors,
    error_rate: ratio(errors.client_4xx + errors.rate_limited_429 + errors.server_5xx, requests),
    server_error_rate: ratio(errors.server_5xx, requests),
    fallbacks,
    fallback_rate: ratio(fallbacks, requests),
    streams: toCount(s.streams),
    usage_estimated: toCount(s.usage_estimated),
    tokens: { prompt: toCount(s.prompt_tokens), completion: toCount(s.completion_tokens) },
    cache: {
      hits: cacheHits,
      misses: cacheMisses,
      hit_rate: ratio(cacheHits, cacheHits + cacheMisses),
    },
    latency_ms: {
      avg: successes > 0 ? round1(latencySum / successes) : null,
      ...percentiles(s.latency_hist),
    },
    ttft_ms: percentiles(s.ttft_hist),
    overhead_ms: percentiles(s.overhead_hist),
  };
}

/** The nil UUID is the rollups' "team" of requests that failed authentication: shown as null. */
export const NO_TEAM = '00000000-0000-0000-0000-000000000000';
/** Rollup dimensions use '' for "none": shown as null. */
export const dimension = (v: string | null | undefined): string | null =>
  v === null || v === undefined || v === '' || v === NO_TEAM ? null : v;

// ----------------------------------------------------------------- cursors ---

/**
 * Keyset pagination of traces, newest first: the cursor is the last row's
 * (created_at, request_id), base64url JSON. Stable under new inserts (no
 * OFFSET drift) and an index range scan. Opaque to clients, but not secret:
 * a tampered cursor only selects other rows the admin may see anyway, and
 * anything malformed is a 400.
 */
export interface TraceCursor {
  createdAt: Date;
  requestId: string;
}

export const encodeCursor = (c: TraceCursor): string =>
  Buffer.from(JSON.stringify([c.createdAt.toISOString(), c.requestId])).toString('base64url');

export function decodeCursor(text: string): TraceCursor {
  try {
    const value: unknown = JSON.parse(Buffer.from(text, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string' &&
      value[1].length > 0 &&
      value[1].length <= 128
    ) {
      const createdAt = new Date(value[0]);
      if (!Number.isNaN(createdAt.getTime()) && createdAt.toISOString() === value[0]) {
        return { createdAt, requestId: value[1] };
      }
    }
  } catch {
    // fall through
  }
  throw Errors.invalidRequest('cursor: not a cursor returned by this API.', 'cursor');
}
