import {
  emptyHistogram,
  recordLatency,
  TRACE_STATUSES,
  type TraceEvent,
  type TraceStatus,
} from '@tomato/core';
import { describe, expect, it } from 'vitest';
import {
  ATTEMPT_COLUMN_NAMES,
  attemptRows,
  buildRollups,
  errorClass,
  NO_TEAM,
  placeOf,
  ROLLUP_COLUMN_NAMES,
  rollupRow,
  TRACE_COLUMN_NAMES,
  traceRow,
  traceWindow,
  utcDay,
  withoutNul,
} from './trace-rows';

const fakeUuid = (lastByte: string) => `0193f1b2-7c4a-7e21-9a3b-1c2d3e4f5a${lastByte}`;
const AT = Date.parse('2026-12-22T10:15:30.250Z');

const event = (over: Partial<TraceEvent> = {}): TraceEvent => ({
  v: 1,
  requestId: 'req_a',
  traceId: '4bf92f3577b34da6a3ce929d0e0e4736',
  spanId: '00f067aa0ba902b7',
  atMs: AT,
  teamId: fakeUuid('01'),
  keyId: fakeUuid('02'),
  route: 'refund-agent',
  status: 'success',
  httpStatus: 200,
  stream: false,
  provider: 'groq',
  model: 'openai/gpt-oss-20b',
  fallback: false,
  attempts: [
    { provider: 'groq', model: 'openai/gpt-oss-20b', outcome: 'ok', ms: 400, retry: false },
  ],
  skipped: [],
  usage: {
    promptTokens: 10,
    cachedTokens: 0,
    completionTokens: 20,
    reasoningTokens: 0,
    costInr: '0.0000000000000001',
    estimated: false,
  },
  latencyMs: 420,
  overheadMs: 20,
  timings: { auth: 0.5 },
  ...over,
});

describe('trace window (partitions and retention)', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');

  it('days are UTC', () => {
    expect(utcDay(Date.parse('2026-12-22T23:59:59.999Z'))).toBe('2026-12-22');
    expect(utcDay(Date.parse('2026-12-23T00:00:00Z'))).toBe('2026-12-23');
    // 05:00 in India on the 23rd is still the 22nd in UTC.
    expect(utcDay(Date.parse('2026-12-23T05:00:00+05:30'))).toBe('2026-12-22');
  });

  it('keeps today minus the retention up to two days ahead', () => {
    expect(traceWindow(now, 30)).toEqual({ oldest: '2026-11-22', newest: '2026-12-24' });
    expect(placeOf(Date.parse('2026-11-22T00:00:00Z'), now, 30)).toBe('store');
    expect(placeOf(Date.parse('2026-11-21T23:59:59.999Z'), now, 30)).toBe('expired');
    expect(placeOf(Date.parse('2026-12-24T23:59:59.999Z'), now, 30)).toBe('store');
    expect(placeOf(Date.parse('2026-12-25T00:00:00Z'), now, 30)).toBe('future');
  });
});

describe('rows', () => {
  it('every trace column has exactly one value, in the same order', () => {
    const row = traceRow(event());
    expect(row).toHaveLength(TRACE_COLUMN_NAMES.length);
    expect(new Set(TRACE_COLUMN_NAMES).size).toBe(TRACE_COLUMN_NAMES.length);
    const byColumn = Object.fromEntries(TRACE_COLUMN_NAMES.map((c, i) => [c, row[i]]));
    expect(byColumn).toMatchObject({
      request_id: 'req_a',
      created_at: new Date(AT),
      team_id: fakeUuid('01'),
      status: 'success',
      http_status: 200,
      fallback_used: false,
      pinned: false,
      attempt_count: 1,
      skipped: '[]',
      chaos: null,
      prompt_tokens: 10,
      cost_inr: '0.0000000000000001',
      usage_estimated: false,
      latency_ms: 420,
      ttft_ms: null,
      overhead_ms: 20,
      timings: '{"auth":0.5}',
    });
  });

  it('cache, topic check and embedding columns (§9, §8.3)', () => {
    const row = traceRow(
      event({
        cache: {
          decision: 'miss',
          semantic: 'searched',
          similarity: 0.9312,
          write: 'rejected',
          writeReason: 'entities',
        },
        guardrails: { piiMode: 'restore', topicCheck: 'semantic', topicSimilarity: 0.41 },
        embedding: { tokens: 12, costInr: '0.0000221647680000' },
      }),
    );
    const byColumn = Object.fromEntries(TRACE_COLUMN_NAMES.map((c, i) => [c, row[i]]));
    expect(byColumn).toMatchObject({
      cache_decision: 'miss',
      cache_reason: null,
      cache_layer: null,
      cache_similarity: 0.9312,
      cache_semantic: 'searched',
      cache_write: 'rejected',
      cache_write_reason: 'entities',
      topic_check: 'semantic',
      topic_similarity: 0.41,
      embedding_tokens: 12,
      embedding_cost_inr: '0.0000221647680000',
    });
    const plain = Object.fromEntries(TRACE_COLUMN_NAMES.map((c, i) => [c, traceRow(event())[i]]));
    for (const c of ['cache_decision', 'topic_check', 'embedding_tokens', 'embedding_cost_inr']) {
      expect(plain[c]).toBeNull();
    }
  });

  it('prompt columns: the registry prompt a request rendered (§11.1)', () => {
    const named = (e: ReturnType<typeof event>) =>
      Object.fromEntries(TRACE_COLUMN_NAMES.map((c, i) => [c, traceRow(e)[i]]));
    expect(
      named(event({ prompt: { name: 'refund-assistant', label: 'production', version: 2 } })),
    ).toMatchObject({
      prompt_name: 'refund-assistant',
      prompt_label: 'production',
      prompt_version: 2,
    });
    expect(named(event())).toMatchObject({
      prompt_name: null,
      prompt_label: null,
      prompt_version: null,
    });
  });

  it('a 401 has no team, usage or routing: NULLs, never undefined', () => {
    const row = traceRow(
      event({
        teamId: undefined,
        keyId: undefined,
        provider: undefined,
        model: undefined,
        usage: undefined,
        attempts: [],
      }),
    );
    expect(row).not.toContain(undefined);
    const byColumn = Object.fromEntries(TRACE_COLUMN_NAMES.map((c, i) => [c, row[i]]));
    expect(byColumn).toMatchObject({ team_id: null, prompt_tokens: null, cost_inr: null });
  });

  it('attempts are numbered from 1 and carry the trace time (same partition)', () => {
    const rows = attemptRows(
      event({
        attempts: [
          { provider: 'groq', model: 'm1', outcome: 'chaos', ms: 0.1, retry: false },
          { provider: 'gemini', model: 'm2', outcome: 'ok', status: 200, ms: 300, retry: true },
        ],
      }),
    );
    expect(rows.map((r) => r.length)).toEqual([
      ATTEMPT_COLUMN_NAMES.length,
      ATTEMPT_COLUMN_NAMES.length,
    ]);
    expect(rows[0]).toEqual([
      'req_a',
      new Date(AT),
      1,
      fakeUuid('01'),
      'groq',
      'm1',
      'chaos',
      null,
      null,
      0.1,
      false,
    ]);
    expect(rows[1]!.slice(2, 4)).toEqual([2, fakeUuid('01')]);
  });

  it('NUL characters, which Postgres text and jsonb refuse, become U+FFFD everywhere', () => {
    const clean = withoutNul(
      event({ requestedModel: 'gpt\u0000-4', skipped: [{ model: 'a\u0000', reason: 'x' }] }),
    );
    expect(clean.requestedModel).toBe('gpt\uFFFD-4');
    expect(clean.skipped[0]!.model).toBe('a\uFFFD');
    expect(clean.latencyMs).toBe(420); // other values untouched
  });
});

describe('rollups', () => {
  it('each status adds to exactly one counter (or none for a success)', () => {
    const http: Record<TraceStatus, number> = {
      success: 200,
      client_error: 400,
      auth_error: 401,
      rate_limited: 429,
      budget_exceeded: 429,
      budget_unavailable: 503,
      providers_rate_limited: 429,
      policy_blocked: 400,
      provider_failed: 502,
      client_aborted: 499,
      server_error: 500,
    };
    const classes = TRACE_STATUSES.map((status) => [
      status,
      errorClass({ status, httpStatus: http[status] }),
    ]);
    expect(Object.fromEntries(classes)).toEqual({
      success: undefined,
      client_error: 'errors4xx',
      auth_error: 'errors4xx',
      rate_limited: 'errors429',
      budget_exceeded: 'errors429',
      budget_unavailable: 'errors5xx',
      providers_rate_limited: 'errors429',
      policy_blocked: 'errors4xx',
      provider_failed: 'errors5xx',
      client_aborted: 'clientAborted',
      server_error: 'errors5xx',
    });
    // A stream that broke after its 200 is a provider failure, not a success.
    expect(errorClass({ status: 'provider_failed', httpStatus: 200 })).toBe('errors5xx');
    // A client that left mid-stream (200 already sent) is still an abort.
    expect(errorClass({ status: 'client_aborted', httpStatus: 200 })).toBe('clientAborted');
  });

  it('one row per minute x team x provider x model x route; NO_TEAM and "" for missing values', () => {
    const rollups = buildRollups([
      event({ requestId: 'a' }),
      event({ requestId: 'b', atMs: AT + 29_000 }), // 10:15:59.250: same minute
      event({ requestId: 'c', atMs: AT + 30_000 }), // 10:16:00.250: next minute
      event({
        requestId: 'd',
        teamId: undefined,
        provider: undefined,
        model: undefined,
        route: undefined,
        status: 'auth_error',
        httpStatus: 401,
        usage: undefined,
      }),
    ]);
    expect(
      rollups.map((r) => [
        r.minute.toISOString(),
        r.teamId,
        r.provider,
        r.model,
        r.route,
        r.requests,
      ]),
    ).toEqual([
      ['2026-12-22T10:15:00.000Z', NO_TEAM, '', '', '', 1],
      ['2026-12-22T10:15:00.000Z', fakeUuid('01'), 'groq', 'openai/gpt-oss-20b', 'refund-agent', 2],
      ['2026-12-22T10:16:00.000Z', fakeUuid('01'), 'groq', 'openai/gpt-oss-20b', 'refund-agent', 1],
    ]);
  });

  it('counters and money count every request; histograms count successes only', () => {
    const [r] = buildRollups([
      event({ requestId: 'ok1', latencyMs: 400, ttftMs: 100, stream: true, overheadMs: 10 }),
      event({ requestId: 'ok2', latencyMs: 800, fallback: true }),
      // A stream that broke after the 200: billed, counted, not timed.
      event({ requestId: 'broken', status: 'provider_failed', latencyMs: 9_000, stream: true }),
      event({
        requestId: 'aborted',
        status: 'client_aborted',
        httpStatus: 200,
        latencyMs: 5,
        usage: { ...event().usage!, estimated: true, costInr: '1.5' },
      }),
      event({
        requestId: 'r429',
        status: 'rate_limited',
        httpStatus: 429,
        latencyMs: 1,
        usage: undefined,
      }),
    ]);
    expect(r).toMatchObject({
      requests: 5,
      successes: 2,
      errors4xx: 0,
      errors429: 1,
      errors5xx: 1,
      clientAborted: 1,
      fallbacks: 1,
      streams: 2,
      usageEstimated: 1,
      promptTokens: 40,
      completionTokens: 80,
      latencySumMs: 1_200,
    });
    const latency = emptyHistogram();
    recordLatency(latency, 400);
    recordLatency(latency, 800);
    expect(r!.latencyHist).toEqual(latency);
    expect(r!.ttftHist.reduce((a, b) => a + b)).toBe(1);
    expect(r!.overheadHist.reduce((a, b) => a + b)).toBe(2); // ok1 (10) and ok2 (20)

    // ₹ is exact: 3 x 1e-16 + 1.5, which floating point cannot represent.
    const row = Object.fromEntries(ROLLUP_COLUMN_NAMES.map((c, i) => [c, rollupRow(r!)[i]]));
    expect(row.cost_inr).toBe('1.5000000000000003');
    expect(rollupRow(r!)).toHaveLength(ROLLUP_COLUMN_NAMES.length);
  });

  it('cache hits and misses are counted (bypasses are not); embedding ₹ is added to cost', () => {
    const [r] = buildRollups([
      event({ requestId: 'h1', cache: { decision: 'hit', layer: 'exact' }, usage: undefined }),
      event({
        requestId: 'h2',
        cache: { decision: 'hit', layer: 'semantic', similarity: 0.97 },
        usage: undefined,
        embedding: { tokens: 10, costInr: '0.25' },
      }),
      event({ requestId: 'm1', cache: { decision: 'miss', semantic: 'searched' } }),
      event({ requestId: 'b1', cache: { decision: 'bypass', reason: 'not_enabled' } }),
      event({ requestId: 'none' }),
    ]);
    expect(r).toMatchObject({ requests: 5, cacheHits: 2, cacheMisses: 1 });
    const row = Object.fromEntries(ROLLUP_COLUMN_NAMES.map((c, i) => [c, rollupRow(r!)[i]]));
    expect(row.cache_hits).toBe(2);
    expect(row.cache_misses).toBe(1);
    // three charged requests (3 x 1e-16) plus one embedding (0.25)
    expect(row.cost_inr).toBe('0.2500000000000003');
  });

  it('rows come out in key order, whatever the input order (same lock order in every worker)', () => {
    const a = event({ requestId: 'x', route: 'a' });
    const b = event({ requestId: 'y', route: 'b' });
    const keys = (rs: ReturnType<typeof buildRollups>) => rs.map((r) => r.route);
    expect(keys(buildRollups([b, a]))).toEqual(['a', 'b']);
    expect(keys(buildRollups([a, b]))).toEqual(['a', 'b']);
  });
});
