import {
  PII_TYPES,
  TRACE_EVENT_VERSION,
  traceEventSchema,
  type TraceEvent,
  type TraceGuardrails,
  type TraceStatus,
} from '@tomato/core';
import { z } from 'zod';
import type { FinalizedRequest, RequestContext } from '../common/middlewares/request-context';
import type { AuthContext } from '../modules/auth/auth.model';

/**
 * Turns a finished request into its trace event (§10.1). Pure: no I/O, so
 * every exit path is unit-testable. Runs in the request finalizer, after the
 * response, so none of this is on the hot path.
 */
export interface TraceInput {
  ctx: RequestContext;
  auth: AuthContext | undefined;
  /** res.statusCode at the end. */
  httpStatus: number;
  /** Whether the response head had been sent when the request ended. */
  headersSent: boolean;
  end: FinalizedRequest;
  /** chat (default) or pii_restore (the restore API: audit only). */
  kind?: TraceEvent['kind'];
  /** Decides whether this trace keeps its previews (§10.5); none = never. */
  keepPreviews?: (event: TraceEvent) => boolean;
}

/**
 * "Client closed request" (as nginx records it): the client went away
 * before we answered, so no status was ever sent.
 */
export const CLIENT_CLOSED_STATUS = 499;

/** What the request ended as, from the client's point of view. */
export function traceStatus(input: TraceInput): TraceStatus {
  const { outcome } = input.ctx;
  if (input.end.aborted) return 'client_aborted';
  // A stream that broke after the 200 went out: the status code says success.
  if (outcome.streamFailed) return 'provider_failed';
  const status = input.httpStatus;
  const code = outcome.errorCode;
  if (status < 400) return 'success';
  if (status === 401 || status === 403) return 'auth_error';
  if (status === 429) {
    if (code === 'budget_exceeded') return 'budget_exceeded';
    if (code === 'providers_rate_limited') return 'providers_rate_limited';
    return 'rate_limited';
  }
  if (code === 'budget_unavailable') return 'budget_unavailable';
  if (code === 'content_policy_violation') return 'policy_blocked'; // Phase 7
  if (status < 500) return 'client_error';
  if (status === 500) return 'server_error';
  return 'provider_failed'; // 502, 503, 504: no provider could serve it
}

const isUuid = (v: string | undefined): v is string =>
  v !== undefined && z.uuid().safeParse(v).success;
const round = (ms: number) => Math.round(ms * 100) / 100;
const nonNegative = (ms: number | undefined) =>
  ms !== undefined && Number.isFinite(ms) ? round(Math.max(0, ms)) : undefined;

/** The event, or the reasons it is invalid (a bug: the caller logs it and drops the trace). */
export function buildTraceEvent(
  input: TraceInput,
): { ok: true; event: TraceEvent } | { ok: false; issues: string[] } {
  const { ctx, auth } = input;
  const { outcome, timings } = ctx;
  const stream = outcome.stream ?? false;
  const billing = outcome.billing;
  const keyPrefix = auth?.keyPrefix ?? outcome.presentedKeyPrefix;

  // Streams: provider time and overhead to the first byte (after that we only relay).
  const providerMs = nonNegative(stream ? timings.provider_ttft : timings.provider);
  const overheadMs = nonNegative(stream ? timings.overhead_ttft : timings.overhead);
  const ttftMs = nonNegative(timings.gateway_ttft);

  const roundedTimings: Record<string, number> = {};
  for (const [name, ms] of Object.entries(timings)) {
    const value = nonNegative(ms);
    if (value !== undefined) roundedTimings[name] = value;
  }

  const candidate = {
    v: TRACE_EVENT_VERSION,
    requestId: ctx.requestId,
    ...(ctx.clientRequestId && { clientRequestId: ctx.clientRequestId }),
    traceId: ctx.trace.traceId,
    spanId: ctx.trace.spanId,
    ...(ctx.trace.parentSpanId && { parentSpanId: ctx.trace.parentSpanId }),
    ...(ctx.sessionId && { sessionId: ctx.sessionId }),
    atMs: Math.round(ctx.arrivedAtMs),

    ...(auth && { teamId: auth.teamId, keyId: auth.keyId }),
    ...(keyPrefix && { keyPrefix }),
    ...(outcome.route && { route: outcome.route }),
    ...(outcome.prompt && { prompt: outcome.prompt }),

    status: traceStatus(input),
    httpStatus: input.end.aborted && !input.headersSent ? CLIENT_CLOSED_STATUS : input.httpStatus,
    ...(outcome.errorCode && { errorCode: outcome.errorCode.slice(0, 64) }),
    stream,

    ...(outcome.requestedModel && { requestedModel: outcome.requestedModel }),
    ...(outcome.provider && { provider: outcome.provider }),
    ...(outcome.model && { model: outcome.model }),
    fallback: outcome.fallback ?? false,
    ...(outcome.pinned && { pinned: true }),
    // Only real (database) policy ids; tests use readable names.
    ...(isUuid(outcome.policyId) && { policyId: outcome.policyId }),
    ...(outcome.routingReason && { routingReason: outcome.routingReason.slice(0, 1000) }),
    attempts: (outcome.attempts ?? []).slice(0, 32).map((a) => ({
      provider: a.provider,
      model: a.model,
      outcome: a.outcome,
      ...(a.status !== undefined && { status: a.status }),
      ...(a.retryAfterMs !== undefined && { retryAfterMs: Math.round(a.retryAfterMs) }),
      ms: round(Math.max(0, a.ms)),
      retry: a.retry,
    })),
    skipped: (outcome.skipped ?? []).slice(0, 64),
    ...(outcome.chaos?.length && { chaos: outcome.chaos.slice(0, 16) }),

    ...(outcome.maxTokens && {
      maxTokens: outcome.maxTokens.value,
      maxTokensSource: outcome.maxTokens.source,
    }),
    ...(outcome.finishReason && { finishReason: outcome.finishReason.slice(0, 64) }),
    ...(outcome.truncated && { truncated: outcome.truncated }),

    // The charged figures: exactly what the ledger records (§7.3).
    ...(billing?.promptTokens !== undefined && {
      usage: {
        promptTokens: billing.promptTokens,
        cachedTokens: billing.cachedPromptTokens ?? 0,
        completionTokens: billing.completionTokens ?? 0,
        reasoningTokens: billing.reasoningTokens ?? 0,
        ...(billing.costInr && { costInr: billing.costInr }),
        estimated: billing.estimated ?? false,
      },
    }),

    latencyMs: round(Math.max(0, input.end.latencyMs)),
    ...(ttftMs !== undefined && { ttftMs }),
    ...(providerMs !== undefined && { providerMs }),
    ...(overheadMs !== undefined && { overheadMs }),
    timings: roundedTimings,
  };

  const guardrails = guardrailsOf(ctx.outcome.guardrails);
  const parsed = traceEventSchema.safeParse({
    ...candidate,
    ...(input.kind && input.kind !== 'chat' && { kind: input.kind }),
    ...(guardrails && { guardrails }),
    ...(outcome.cache && { cache: outcome.cache }),
    ...(billing?.embedding && {
      embedding: { tokens: billing.embedding.tokens, costInr: billing.embedding.costInr },
    }),
  });
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`),
    };
  }
  const event = parsed.data;
  // Previews only for the sampled share, decided on the finished event (status, latency).
  const previews = ctx.previews;
  if (previews && (previews.prompt || previews.response) && input.keepPreviews?.(event)) {
    event.previews = {
      ...(previews.prompt && { prompt: previews.prompt }),
      ...(previews.response && { response: previews.response }),
    };
  }
  return { ok: true, event };
}

/** Kinds and counts only: values never reach a trace. undefined = the guardrails never ran. */
function guardrailsOf(g: RequestContext['outcome']['guardrails']): TraceGuardrails | undefined {
  if (!g) return undefined;
  const out: TraceGuardrails = {};
  if (g.pii) {
    out.piiMode = g.pii.mode;
    const types = PII_TYPES.filter((t) => (g.pii!.found[t] ?? 0) > 0);
    if (types.length > 0) out.piiTypes = types;
    out.piiVault = g.pii.vault;
    out.piiApplied = g.pii.applied;
    const restored = Object.fromEntries(
      PII_TYPES.flatMap((t) => ((g.pii!.restored[t] ?? 0) > 0 ? [[t, g.pii!.restored[t]!]] : [])),
    );
    if (Object.keys(restored).length > 0) {
      out.piiRestored = restored;
      out.piiScope = g.pii.scope;
    }
  }
  if (g.blockedTopic) out.blockedTopic = g.blockedTopic.slice(0, 200);
  if (g.topicCheck) out.topicCheck = g.topicCheck;
  if (g.topicSimilarity !== undefined) out.topicSimilarity = g.topicSimilarity;
  if (g.schema) {
    out.schemaResult = g.schema.result;
    out.repair = g.schema.repair;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}
