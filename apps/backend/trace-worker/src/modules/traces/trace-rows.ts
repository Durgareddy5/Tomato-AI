import {
  emptyHistogram,
  formatDecimal,
  INR_COST_SCALE,
  parseDecimal,
  PII_TYPES,
  recordLatency,
  type SchemaResult,
  type TraceEvent,
} from '@tomato/core';

/**
 * Pure mapping from trace events to database rows (§10.3, §13.5): no I/O,
 * so every rule here is unit-tested. trace-store.ts sends the rows.
 */

const DAY_MS = 86_400_000;
/** Partitions are kept this many days ahead (obs.ensure_day_partitions). */
export const PARTITION_DAYS_AHEAD = 2;
/** The "team" of requests that failed authentication, in the rollups (§13.5). */
export const NO_TEAM = '00000000-0000-0000-0000-000000000000';

/** The UTC day of an epoch-ms instant, as 'YYYY-MM-DD' (a partition's day). */
export const utcDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/**
 * The days a trace can be stored on: from `oldest` (today minus the
 * retention) to `newest` (the last day partitions are kept ahead for).
 * 'YYYY-MM-DD' strings compare in date order.
 */
export function traceWindow(nowMs: number, retentionDays: number) {
  return {
    oldest: utcDay(nowMs - retentionDays * DAY_MS),
    newest: utcDay(nowMs + PARTITION_DAYS_AHEAD * DAY_MS),
  };
}

/**
 * Where an event of this arrival time goes:
 * - `store`: within the window;
 * - `expired`: older than retention: its partition is (or is about to be)
 *   dropped, so it is acknowledged without writing (e.g. after a long outage);
 * - `future`: more than PARTITION_DAYS_AHEAD days ahead: a broken clock, a
 *   dead letter for an operator rather than a partition created for it.
 */
export function placeOf(atMs: number, nowMs: number, retentionDays: number) {
  const day = utcDay(atMs);
  const { oldest, newest } = traceWindow(nowMs, retentionDays);
  if (day < oldest) return 'expired' as const;
  if (day > newest) return 'future' as const;
  return 'store' as const;
}

/**
 * Postgres text and jsonb cannot hold U+0000; a client-supplied string
 * (e.g. the requested model) with one would fail the whole insert. Replaced
 * by U+FFFD, everywhere in the event.
 */
export function withoutNul<T>(value: T): T {
  if (typeof value === 'string') return value.replaceAll('\u0000', '\uFFFD') as T;
  if (Array.isArray(value)) return value.map(withoutNul) as T;
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [withoutNul(k), withoutNul(v)]),
    ) as T;
  }
  return value;
}

/** obs.traces columns, each with its value: columns and values cannot drift apart. */
const TRACE_COLUMNS: ReadonlyArray<readonly [string, (e: TraceEvent) => unknown]> = [
  ['request_id', (e) => e.requestId],
  ['created_at', (e) => new Date(e.atMs)],
  ['trace_id', (e) => e.traceId],
  ['span_id', (e) => e.spanId],
  ['parent_span_id', (e) => e.parentSpanId ?? null],
  ['session_id', (e) => e.sessionId ?? null],
  ['client_request_id', (e) => e.clientRequestId ?? null],
  ['team_id', (e) => e.teamId ?? null],
  ['key_id', (e) => e.keyId ?? null],
  ['key_prefix', (e) => e.keyPrefix ?? null],
  ['route', (e) => e.route ?? null],
  ['status', (e) => e.status],
  ['http_status', (e) => e.httpStatus],
  ['error_code', (e) => e.errorCode ?? null],
  ['stream', (e) => e.stream],
  ['requested_model', (e) => e.requestedModel ?? null],
  ['provider', (e) => e.provider ?? null],
  ['model', (e) => e.model ?? null],
  ['fallback_used', (e) => e.fallback],
  ['pinned', (e) => e.pinned ?? false],
  ['policy_id', (e) => e.policyId ?? null],
  ['routing_reason', (e) => e.routingReason ?? null],
  ['attempt_count', (e) => e.attempts.length],
  ['skipped', (e) => JSON.stringify(e.skipped)],
  ['chaos', (e) => e.chaos ?? null],
  ['max_tokens', (e) => e.maxTokens ?? null],
  ['max_tokens_source', (e) => e.maxTokensSource ?? null],
  ['finish_reason', (e) => e.finishReason ?? null],
  ['truncated', (e) => e.truncated ?? null],
  ['prompt_tokens', (e) => e.usage?.promptTokens ?? null],
  ['cached_tokens', (e) => e.usage?.cachedTokens ?? null],
  ['completion_tokens', (e) => e.usage?.completionTokens ?? null],
  ['reasoning_tokens', (e) => e.usage?.reasoningTokens ?? null],
  ['cost_inr', (e) => e.usage?.costInr ?? null],
  ['usage_estimated', (e) => e.usage?.estimated ?? null],
  ['latency_ms', (e) => e.latencyMs],
  ['ttft_ms', (e) => e.ttftMs ?? null],
  ['provider_ms', (e) => e.providerMs ?? null],
  ['overhead_ms', (e) => e.overheadMs ?? null],
  ['timings', (e) => JSON.stringify(e.timings)],
  ['pii_mode', (e) => e.guardrails?.piiMode ?? null],
  ['pii_types', (e) => (e.guardrails?.piiTypes?.length ? e.guardrails.piiTypes : null)],
  ['pii_vault', (e) => e.guardrails?.piiVault ?? null],
  ['pii_applied', (e) => e.guardrails?.piiApplied ?? null],
  ['pii_restored', (e) => (e.guardrails?.piiMode ? restoredTotal(e) : null)],
  ['blocked_topic', (e) => e.guardrails?.blockedTopic ?? null],
  ['schema_valid', (e) => schemaValid(e.guardrails?.schemaResult)],
  ['repair_used', (e) => repairUsed(e)],
  ['prompt_preview', (e) => e.previews?.prompt ?? null],
  ['response_preview', (e) => e.previews?.response ?? null],
  ['cache_decision', (e) => e.cache?.decision ?? null],
  ['cache_reason', (e) => e.cache?.reason ?? null],
  ['cache_layer', (e) => e.cache?.layer ?? null],
  ['cache_similarity', (e) => e.cache?.similarity ?? null],
  ['cache_semantic', (e) => e.cache?.semantic ?? null],
  ['cache_write', (e) => e.cache?.write ?? null],
  ['cache_write_reason', (e) => e.cache?.writeReason ?? null],
  ['topic_check', (e) => e.guardrails?.topicCheck ?? null],
  ['topic_similarity', (e) => e.guardrails?.topicSimilarity ?? null],
  ['embedding_tokens', (e) => e.embedding?.tokens ?? null],
  ['embedding_cost_inr', (e) => e.embedding?.costInr ?? null],
  ['prompt_name', (e) => e.prompt?.name ?? null],
  ['prompt_label', (e) => e.prompt?.label ?? null],
  ['prompt_version', (e) => e.prompt?.version ?? null],
];

const restoredTotal = (e: TraceEvent): number =>
  Object.values(e.guardrails?.piiRestored ?? {}).reduce((sum, n) => sum + (n ?? 0), 0);

/** valid or repaired = true; invalid or cut by the output cap = false; not checked = NULL. */
function schemaValid(result: SchemaResult | undefined): boolean | null {
  if (result === 'valid' || result === 'repaired') return true;
  if (result === 'invalid' || result === 'truncated') return false;
  return null;
}

/** Whether the one repair attempt was made; NULL when there was no schema check. */
function repairUsed(e: TraceEvent): boolean | null {
  const { schemaResult, repair } = e.guardrails ?? {};
  if (schemaResult === undefined || schemaResult === 'unchecked') return null;
  return repair === 'attempted' || repair === 'failed';
}

export const AUDIT_COLUMN_NAMES = [
  'request_id',
  'team_id',
  'scope',
  'token_type',
  'restored',
  'at',
];
/**
 * platform.pii_restore_audit rows (§8.2): one per token type the request
 * restored, with how many. Never a value: the event carries none.
 */
export const auditRows = (e: TraceEvent): unknown[][] => {
  const g = e.guardrails;
  if (!g?.piiRestored || !g.piiScope || !e.teamId) return [];
  return PII_TYPES.flatMap((type) => {
    const n = g.piiRestored?.[type];
    return n ? [[e.requestId, e.teamId, g.piiScope, type, n, new Date(e.atMs)]] : [];
  });
};
export const TRACE_COLUMN_NAMES = TRACE_COLUMNS.map(([name]) => name);
export const traceRow = (e: TraceEvent): unknown[] => TRACE_COLUMNS.map(([, value]) => value(e));

export const ATTEMPT_COLUMN_NAMES = [
  'request_id',
  'created_at',
  'attempt_no',
  'team_id',
  'provider',
  'model',
  'outcome',
  'http_status',
  'retry_after_ms',
  'duration_ms',
  'retry',
];
/** One row per provider attempt, numbered from 1, in the trace's partition. */
export const attemptRows = (e: TraceEvent): unknown[][] =>
  e.attempts.map((a, i) => [
    e.requestId,
    new Date(e.atMs),
    i + 1,
    e.teamId ?? null,
    a.provider,
    a.model,
    a.outcome,
    a.status ?? null,
    a.retryAfterMs ?? null,
    a.ms,
    a.retry,
  ]);

// ------------------------------------------------------------------ rollups ---

/** One obs.metrics_rollup_1m row's worth of increments. */
export interface RollupDelta {
  minute: Date;
  teamId: string;
  provider: string;
  model: string;
  route: string;
  requests: number;
  successes: number;
  errors4xx: number;
  errors429: number;
  errors5xx: number;
  clientAborted: number;
  fallbacks: number;
  streams: number;
  usageEstimated: number;
  promptTokens: number;
  completionTokens: number;
  /** Exact ₹ at INR_COST_SCALE (16) decimals: the request's charge plus its embedding. */
  costUnits: bigint;
  latencySumMs: number;
  latencyHist: number[];
  ttftHist: number[];
  overheadHist: number[];
  /** Cacheable requests (§9.7): hit rate = hits / (hits + misses). Bypasses are not counted. */
  cacheHits: number;
  cacheMisses: number;
}

/**
 * Which error counter a request adds to (§10.4). Exactly one, or none for a
 * success:
 * - a client that went away: `clientAborted` (neither our error nor theirs);
 * - a stream that broke after its 200: `errors5xx`, a provider failure that
 *   the status code hides;
 * - otherwise by HTTP status: 429, other 4xx, 5xx.
 */
export function errorClass(
  e: Pick<TraceEvent, 'status' | 'httpStatus'>,
): 'errors4xx' | 'errors429' | 'errors5xx' | 'clientAborted' | undefined {
  if (e.status === 'success') return undefined;
  if (e.status === 'client_aborted') return 'clientAborted';
  if (e.httpStatus === 429) return 'errors429';
  if (e.httpStatus >= 400 && e.httpStatus < 500) return 'errors4xx';
  return 'errors5xx';
}

/** JSON of the tuple: unambiguous whatever characters the values contain. */
const rollupKey = (d: Pick<RollupDelta, 'minute' | 'teamId' | 'provider' | 'model' | 'route'>) =>
  JSON.stringify([d.minute.toISOString(), d.teamId, d.provider, d.model, d.route]);

/**
 * Per-minute rollups of these events (§10.4), one delta per
 * minute × team × provider × model × route, ordered by key: concurrent
 * workers then lock the same rows in the same order (no deadlock).
 *
 * - The minute is the arrival minute (the trace's created_at), so a
 *   request's rollup and its trace row agree on time.
 * - Counters, tokens and ₹ count every request.
 * - Latency, TTFT and overhead histograms (and the latency sum) count
 *   SUCCESSES only: p95 means "how long a served request takes", so a burst
 *   of instant 401s or 429s cannot make latency look better. Errors are
 *   counted, not timed (their exact latency stays in the trace row).
 */
export function buildRollups(events: readonly TraceEvent[]): RollupDelta[] {
  const byKey = new Map<string, RollupDelta>();
  for (const e of events) {
    const dims = {
      minute: new Date(Math.floor(e.atMs / 60_000) * 60_000),
      teamId: e.teamId ?? NO_TEAM,
      provider: e.provider ?? '',
      model: e.model ?? '',
      route: e.route ?? '',
    };
    const key = rollupKey(dims);
    let d = byKey.get(key);
    if (!d) {
      d = {
        ...dims,
        requests: 0,
        successes: 0,
        errors4xx: 0,
        errors429: 0,
        errors5xx: 0,
        clientAborted: 0,
        fallbacks: 0,
        streams: 0,
        usageEstimated: 0,
        promptTokens: 0,
        completionTokens: 0,
        costUnits: 0n,
        latencySumMs: 0,
        latencyHist: emptyHistogram(),
        ttftHist: emptyHistogram(),
        overheadHist: emptyHistogram(),
        cacheHits: 0,
        cacheMisses: 0,
      };
      byKey.set(key, d);
    }

    d.requests += 1;
    const error = errorClass(e);
    if (error) d[error] += 1;
    if (e.fallback) d.fallbacks += 1;
    if (e.stream) d.streams += 1;
    if (e.usage) {
      if (e.usage.estimated) d.usageEstimated += 1;
      d.promptTokens += e.usage.promptTokens;
      d.completionTokens += e.usage.completionTokens;
      // The schema allows at most 16 decimals, so this never rounds (or throws).
      if (e.usage.costInr) d.costUnits += parseDecimal(e.usage.costInr, INR_COST_SCALE);
    }
    // The embedding is its own ledger row: added here so the rollup's ₹ matches the ledger.
    if (e.embedding) d.costUnits += parseDecimal(e.embedding.costInr, INR_COST_SCALE);
    if (e.cache?.decision === 'hit') d.cacheHits += 1;
    if (e.cache?.decision === 'miss') d.cacheMisses += 1;
    if (e.status === 'success') {
      d.successes += 1;
      d.latencySumMs += e.latencyMs;
      recordLatency(d.latencyHist, e.latencyMs);
      if (e.ttftMs !== undefined) recordLatency(d.ttftHist, e.ttftMs);
      if (e.overheadMs !== undefined) recordLatency(d.overheadHist, e.overheadMs);
    }
  }
  return [...byKey.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, d]) => d);
}

export const ROLLUP_COLUMN_NAMES = [
  'minute',
  'team_id',
  'provider',
  'model',
  'route',
  'requests',
  'successes',
  'errors_4xx',
  'errors_429',
  'errors_5xx',
  'client_aborted',
  'fallbacks',
  'streams',
  'usage_estimated',
  'prompt_tokens',
  'completion_tokens',
  'cost_inr',
  'latency_sum_ms',
  'latency_hist',
  'ttft_hist',
  'overhead_hist',
  'cache_hits',
  'cache_misses',
];
export const rollupRow = (d: RollupDelta): unknown[] => [
  d.minute,
  d.teamId,
  d.provider,
  d.model,
  d.route,
  d.requests,
  d.successes,
  d.errors4xx,
  d.errors429,
  d.errors5xx,
  d.clientAborted,
  d.fallbacks,
  d.streams,
  d.usageEstimated,
  d.promptTokens,
  d.completionTokens,
  formatDecimal(d.costUnits, INR_COST_SCALE),
  d.latencySumMs,
  d.latencyHist,
  d.ttftHist,
  d.overheadHist,
  d.cacheHits,
  d.cacheMisses,
];
