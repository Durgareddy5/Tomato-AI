/**
 * Response shapes of the control-plane API (snake_case, as sent). Money is a
 * decimal string, never a float; times are ISO strings.
 */

export type TeamRole = 'owner' | 'admin' | 'viewer';
export type WindowName = '15m' | '1h' | '24h' | '7d';

export interface Me {
  user: { id: string; email: string; name: string } | null;
  admin_token: boolean;
  platform_admin: boolean;
  teams: Array<{ id: string; name: string; status: string; role: TeamRole }>;
}

export interface Team {
  id: string;
  name: string;
  status: 'active' | 'suspended';
  created_at: string;
}

export interface ApiKey {
  id: string;
  team_id: string;
  name: string;
  prefix: string;
  rpm: number;
  status: 'active' | 'revoked';
  last_used_at: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface Budget {
  period: 'daily' | 'monthly';
  limit_inr: string | null;
  limit_tokens: string | null;
  warn_pct: number;
}

export interface TeamDetail {
  team: Team;
  keys: ApiKey[];
  budgets: Budget[];
  blocked_topics: string[];
}

export interface BudgetsResponse {
  data: Budget[];
  usage: {
    daily: { spent_inr: string; spent_tokens: string };
    monthly: { spent_inr: string; spent_tokens: string };
    source: 'ledger';
  };
}

export interface Member {
  user_id: string;
  email: string;
  name: string;
  role: TeamRole;
  last_login_at: string | null;
}

export type PiiMode = 'restore' | 'mask' | 'tokenize_only';
export interface Guardrails {
  pii_mode: PiiMode;
  pii_ttl_s: number;
  store_prompts: boolean;
  blocked_topics: string[];
}

export type CacheScope = 'none' | 'team' | 'user';
export interface CachePolicy {
  enabled: boolean;
  threshold: number;
  ttl_s: number;
  rules: Array<{
    route: string;
    scope: CacheScope;
    threshold: number | null;
    ttl_s: number | null;
  }>;
}

export type RoutingStrategy = 'cheapest' | 'fastest' | 'quality';
export interface RoutingEntry {
  provider: string;
  model: string;
  role: 'primary' | 'fallback' | 'shadow';
  weight: number;
}
export interface RoutingPolicy {
  id: string;
  scope: 'platform' | 'team';
  route: string | null;
  strategy: RoutingStrategy;
  timeout_ms: number;
  updated_at: string;
  /** Served models only (primary, fallback). */
  entries: RoutingEntry[];
  /** Shadow traffic (§11.3): a copy of sample_pct% of requests goes to this model. */
  shadow: RoutingShadow | null;
}
export interface RoutingShadow {
  provider: string;
  model: string;
  sample_pct: number;
}

export interface ModelInfo {
  id: string;
  provider: string;
  configured: boolean;
  tier: 'fast' | 'balanced' | 'quality';
  preview: boolean;
  context_window: number;
  max_output_tokens: number;
  capabilities: {
    streaming: boolean;
    tools: boolean;
    json_mode: boolean;
    json_schema: boolean;
    reasoning: boolean;
  };
  timeouts: { first_token_ms: number; total_ms: number };
  price: {
    currency: 'USD';
    input_per_1m: string;
    cached_input_per_1m: string | null;
    output_per_1m: string;
    usd_inr_rate: string;
    source: string;
    checked_on: string;
  } | null;
}

export interface LiveModel {
  provider: string;
  model: string;
  configured: boolean;
  state: 'closed' | 'open' | 'half_open';
  opened_at: string | null;
  probe_in_ms: number | null;
  consecutive_failures: number;
  window: { requests: number; failures: number };
  rate_limited_for_ms: number | null;
}
export interface LiveProviders {
  at: string;
  redis: 'ok' | 'unreachable';
  data: LiveModel[];
}

// ---------------------------------------------------------------- analytics

export interface Percentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}
export interface Metrics {
  requests: number;
  successes: number;
  errors: {
    client_4xx: number;
    rate_limited_429: number;
    server_5xx: number;
    client_aborted: number;
  };
  error_rate: number | null;
  server_error_rate: number | null;
  fallbacks: number;
  fallback_rate: number | null;
  streams: number;
  usage_estimated: number;
  tokens: { prompt: number; completion: number };
  cache: { hits: number; misses: number; hit_rate: number | null };
  latency_ms: Percentiles & { avg: number | null };
  ttft_ms: Percentiles;
  overhead_ms: Percentiles;
}
export interface WindowInfo {
  name: WindowName;
  from: string;
  to: string;
  bucket_ms?: number;
}
export interface MetricsResponse {
  window: WindowInfo;
  group_by: string | null;
  data: Array<
    Metrics & {
      team_id?: string | null;
      team_name?: string | null;
      provider?: string | null;
      model?: string | null;
      route?: string | null;
    }
  >;
}
export interface TimeseriesResponse {
  window: WindowInfo;
  data: Array<Metrics & { t: string }>;
}
export interface Money {
  cost_inr: string;
  requests: number;
  ledger_rows: number;
  tokens: { prompt: number; completion: number };
}
export interface SpendResponse {
  window: WindowInfo;
  group_by: string;
  total: Money;
  data: Array<
    Money & {
      team_id?: string | null;
      team_name?: string | null;
      provider?: string | null;
      model?: string | null;
      kind?: string | null;
    }
  >;
  series: Array<Money & { t: string }>;
}
export interface ProviderStats {
  provider: string;
  model: string;
  attempts: number;
  calls: number;
  ok: number;
  failed: number;
  error_rate: number | null;
  rescued: number;
  not_called: Record<string, number>;
  outcomes: Record<string, number>;
  ok_latency_ms: { p50: number | null; p95: number | null };
}
export interface ProvidersResponse {
  window: WindowInfo;
  data: ProviderStats[];
}

export interface StreamHealth {
  stream: string;
  length: number;
  oldest_age_ms: number | null;
  groups: Array<{
    name: string;
    consumers: number;
    pending: number;
    lag: number | null;
    last_delivered_id: string;
  }>;
  dead_letters: number;
}
export interface PipelineResponse {
  status: 'ok' | 'delayed' | 'redis_unreachable';
  data_delayed_ms: number | null;
  streams?: { traces: StreamHealth; usage: StreamHealth };
  losses?: Record<string, number>;
  postgres: { last_trace_at: string | null; traces_per_second: number };
}

// ------------------------------------------------------------------- traces

/** @tomato/core TRACE_STATUSES. */
export const TRACE_STATUSES = [
  'success',
  'client_error',
  'auth_error',
  'rate_limited',
  'budget_exceeded',
  'budget_unavailable',
  'providers_rate_limited',
  'policy_blocked',
  'provider_failed',
  'client_aborted',
  'server_error',
] as const;
export type TraceStatus = (typeof TRACE_STATUSES)[number];

export interface TraceSummary {
  request_id: string;
  created_at: string;
  trace_id: string;
  span_id: string;
  parent_span_id: string | null;
  session_id: string | null;
  client_request_id: string | null;
  team_id: string | null;
  key_prefix: string | null;
  route: string | null;
  status: TraceStatus;
  http_status: number;
  error_code: string | null;
  stream: boolean;
  requested_model: string | null;
  provider: string | null;
  model: string | null;
  fallback_used: boolean;
  attempt_count: number;
  prompt_tokens: number | null;
  completion_tokens: number | null;
  cost_inr: string | null;
  latency_ms: number;
  ttft_ms: number | null;
  overhead_ms: number | null;
  prompt_name: string | null;
  prompt_label: string | null;
  prompt_version: number | null;
}

/** The full obs.traces row (GET /api/traces/:id sends `SELECT *`). numeric columns arrive as strings. */
export type TraceRow = TraceSummary & {
  key_id: string | null;
  pinned: boolean;
  policy_id: string | null;
  routing_reason: string | null;
  skipped: Array<{ provider: string; model: string; reason: string }>;
  chaos: string[] | null;
  max_tokens: number | null;
  max_tokens_source: string | null;
  finish_reason: string | null;
  truncated: string | null;
  cached_tokens: number | null;
  reasoning_tokens: number | null;
  usage_estimated: boolean | null;
  provider_ms: number | null;
  timings: Record<string, number>;
  pii_mode: string | null;
  pii_types: string[] | null;
  pii_vault: string | null;
  pii_applied: 'none' | 'tokens' | 'masks' | null;
  pii_restored: number | null;
  blocked_topic: string | null;
  schema_valid: boolean | null;
  repair_used: boolean | null;
  prompt_preview: string | null;
  response_preview: string | null;
  cache_decision: 'hit' | 'miss' | 'bypass' | null;
  cache_reason: string | null;
  cache_layer: 'exact' | 'semantic' | null;
  cache_similarity: number | null;
  cache_semantic: string | null;
  cache_write: string | null;
  cache_write_reason: string | null;
  topic_check: string | null;
  topic_similarity: number | null;
  embedding_tokens: number | null;
  embedding_cost_inr: string | null;
};

export interface TracesResponse {
  range: { from: string; to: string };
  data: TraceSummary[];
  next_cursor: string | null;
}

export interface Attempt {
  attempt_no: number;
  provider: string;
  model: string;
  outcome: string;
  http_status: number | null;
  retry_after_ms: number | null;
  duration_ms: number;
  retry: boolean;
}

export interface Span {
  trace_id?: string;
  span_id: string;
  parent_span_id: string | null;
  created_at: string;
  session_id?: string | null;
  team_id?: string | null;
  name: string;
  kind: 'agent' | 'tool';
  status: 'ok' | 'error';
  duration_ms: number;
  attrs: Record<string, string | number | boolean | null>;
}

export interface TraceDetail {
  trace: TraceRow;
  attempts: Attempt[];
  trace_requests: TraceSummary[];
  spans: Span[];
}

export interface SessionSummary {
  session_id: string;
  team_id: string | null;
  started_at: string;
  last_at: string;
  requests: number;
  turns: number;
  errors: number;
  fallbacks: number;
  tokens: string;
  cost_inr: string;
  routes: string[];
  models: string[];
}
export interface SessionsResponse {
  range: { from: string; to: string };
  data: SessionSummary[];
  next_cursor: string | null;
}
export type SessionRequest = TraceSummary & {
  finish_reason: string | null;
  cache_decision: string | null;
  schema_valid: boolean | null;
  repair_used: boolean | null;
  pii_applied: 'none' | 'tokens' | 'masks' | null;
  blocked_topic: string | null;
  prompt_preview: string | null;
  response_preview: string | null;
};
export interface SessionDetail {
  session_id: string;
  team_id: string;
  requests: SessionRequest[];
  spans: Span[];
}

// ------------------------------------------------------------------ prompts

export interface Prompt {
  id: string;
  name: string;
  description: string;
  created_at: string;
  labels: Record<string, number>;
}
export interface PromptVersionSummary {
  version: number;
  message: string;
  author: string;
  author_name: string | null;
  created_at: string;
}
export interface PromptVariable {
  name: string;
  type: string;
  required: boolean;
  description?: string;
}
export interface PromptVersion {
  id: string;
  version: number;
  template: string;
  variables: PromptVariable[];
  config: Record<string, unknown>;
  message: string;
  author: string;
  created_at: string;
  labels: string[];
}
export interface Promotion {
  label: string;
  from_version: number | null;
  to_version: number;
  eval_run_id: string | null;
  reason: string;
  actor: string;
  actor_name: string | null;
  at: string;
}
export interface PromptDetail {
  prompt: Prompt;
  versions: PromptVersionSummary[];
  promotions: Promotion[];
}

// -------------------------------------------------------------------- evals

export interface Dataset {
  id: string;
  name: string;
  description: string;
  created_at: string;
  latest_version?: number | null;
}
export interface DatasetVersion {
  version: number;
  message: string;
  case_count: number;
  created_by: string;
  created_at: string;
}
export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed';
export interface EvalRun {
  id: string;
  status: RunStatus;
  error: string | null;
  prompt: string;
  versions: number[];
  models: string[];
  dataset: string;
  dataset_version: number;
  settings: Record<string, unknown>;
  progress: { done: number; total: number };
  created_by: string;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
}
export interface EvalCell {
  version: number;
  model: string;
  planned: number;
  n: number;
  correct: number;
  accuracy: number | null;
  /** Wilson 95% interval of the accuracy. */
  ci95: { low: number; high: number } | null;
  errors: number;
  error_rate: number | null;
  valid_json_rate: number | null;
  latency_ms: { avg: number | null; p95: number | null };
  tokens: { prompt: number; completion: number };
  cost_inr: string;
  cost_per_case_inr: string | null;
  cost_complete: boolean;
  is_best: boolean;
  within_noise: boolean;
}
export interface EvalResult {
  position: number;
  case: string;
  version: number;
  model: string;
  /** null: the case failed (see error) and counts as wrong. */
  correct: boolean | null;
  valid_json: boolean | null;
  /** What the scorer compared, e.g. 'decision: expected "refunded", got "escalated"'. */
  detail: string | null;
  error: string | null;
  http_status: number | null;
  latency_ms: number | null;
  request_id: string | null;
  cost_inr: string | null;
  /** The answer as scored (content clipped at 20k chars); null when the case failed. */
  output: { content: string | null; tool_calls: Array<{ name: string; arguments: string }> } | null;
}

// -------------------------------------------------------------------- audit

export interface AuditEntry {
  id: string;
  at: string;
  actor: string;
  actor_name: string | null;
  actor_email: string | null;
  actor_kind: string;
  team_id: string | null;
  team_name: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  before: unknown;
  after: unknown;
}
export interface AuditResponse {
  data: AuditEntry[];
  next_cursor: string | null;
}
