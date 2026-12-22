import type { Logger } from '@tomato/observability';
import {
  ProviderError,
  UpstreamAbortedError,
  type CallContext,
  type ModelSpec,
  type ProviderErrorKind,
} from '@tomato/providers';
import { BudgetExceededError } from '../billing/budget-errors';
import type { RoutePlan, SkipReason } from '../routing/router';
import type { LatencyKind } from '../routing/latency-stats';
import { modelKey, type HealthStore, type ModelStatus } from './breaker-store';
import type { ChaosSpec } from './chaos';
import type { RetryBudget } from './retry-budget';

/**
 * The failover loop (§6.3–§6.5). Generic over what "an attempt" is:
 * - non-streaming: the full completion,
 * - streaming: the provider answered AND the first chunk arrived, because
 *   after the first byte reaches the client there is no fallback (§5.1).
 */

/** 'budget': the team could not afford this model when it came to its turn (no call made). */
export type AttemptOutcome =
  'ok' | 'chaos' | 'probe_busy' | 'deadline' | 'budget' | ProviderErrorKind;

export interface AttemptRecord {
  provider: string;
  model: string;
  outcome: AttemptOutcome;
  /** The provider's HTTP status, when it answered with an error. */
  status?: number;
  /** The provider's Retry-After on a 429, in ms. */
  retryAfterMs?: number;
  ms: number;
  /** True for the second try on the same model. */
  retry: boolean;
}

export interface FailoverSuccess<T> {
  spec: ModelSpec;
  value: T;
  attempts: AttemptRecord[];
  /** The model that answered is not the first choice of the plan. */
  fallbackUsed: boolean;
}

/** Every candidate failed, the deadline passed, or there was no candidate at all. */
export class AllProvidersFailedError extends Error {
  constructor(
    readonly attempts: AttemptRecord[],
    readonly skipped: RoutePlan['skipped'],
    readonly deadlineExceeded: boolean,
  ) {
    super('All providers failed');
    this.name = 'AllProvidersFailedError';
  }
}

/**
 * Every candidate failed only because providers are at capacity: each one
 * that was tried answered 429, and each one skipped for health was skipped
 * because of a 429 cooldown. The client gets 429 + Retry-After rather than
 * a 502, because waiting is exactly what fixes it (§6.3).
 */
export class ProvidersRateLimitedError extends Error {
  constructor(
    readonly attempts: AttemptRecord[],
    readonly skipped: RoutePlan['skipped'],
    /** Shortest wait across the candidates. */
    readonly retryAfterMs: number,
    /** Where that wait came from: a provider's Retry-After, our cooldown, or the default. */
    readonly waitSource: 'provider' | 'cooldown' | 'default',
  ) {
    super('All providers are rate limiting');
    this.name = 'ProvidersRateLimitedError';
  }
}

/** No model in the catalog/policy can serve this request's features at all. */
export class NoCapableModelError extends Error {
  constructor(readonly skipped: RoutePlan['skipped']) {
    super('No available model supports this request');
    this.name = 'NoCapableModelError';
  }
}

/** Skip reasons that describe the request, not the models' health. */
const CAPABILITY_REASONS: ReadonlySet<SkipReason> = new Set([
  'no_streaming',
  'no_tools',
  'no_json_mode',
  'no_json_schema',
  'context_window',
  'max_output_tokens',
]);

/**
 * 429 cooldown bounds. `defaultMs` is used when a provider gives no
 * Retry-After; the gateway overrides it from PROVIDER_RETRY_AFTER_DEFAULT_SECONDS,
 * which also becomes the client's Retry-After in that case, so a client that
 * waits as told never finds the model still cooling down.
 */
/** Skip reasons that describe a model's health (the rest: request features or config). */
const HEALTH_REASONS: ReadonlySet<SkipReason> = new Set(['breaker_open', 'cooling_down']);

export const RATE_LIMIT_COOLDOWN = { defaultMs: 5_000, minMs: 1_000, maxMs: 60_000 } as const;
/** Retry a 429 on the same model only if the provider asks us to wait at most this long. */
const RETRY_429_IF_WITHIN_MS = 1_000;

export interface FailoverDeps {
  health: HealthStore;
  retryBudget: Pick<RetryBudget, 'recordRequest' | 'tryRetry'>;
  /** Models of a provider, used when that provider rejects our API key. */
  modelsOfProvider: (provider: string) => ModelSpec[];
  recordLatency: (spec: ModelSpec, kind: LatencyKind, ms: number) => void;
  logger?: Logger;
  /** Wait assumed when a provider's 429 has no Retry-After (default 5 s). */
  rateLimitDefaultWaitMs?: number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
}

export interface FailoverInput {
  plan: RoutePlan;
  /** Health read before routing: tells which candidates are HALF-OPEN. */
  status: ReadonlyMap<string, ModelStatus>;
  chaos: ChaosSpec;
  call: CallContext;
  deadlineMs: number;
  latencyKind: LatencyKind;
  /**
   * Filled in as attempts happen. Pass your own array to read the chain
   * whatever the outcome, including a ProviderError that is re-thrown.
   */
  attempts?: AttemptRecord[];
  /**
   * Reserves the team's budget for this candidate just before it is tried
   * (§7.2). false = it does not fit what is left: the candidate is skipped
   * (outcome 'budget'), not retried, not counted against the model's health.
   */
  reserve?: (spec: ModelSpec) => Promise<boolean>;
}

export class FailoverExecutor {
  private readonly sleep: NonNullable<FailoverDeps['sleep']>;
  private readonly random: () => number;
  private readonly defaultWaitMs: number;

  constructor(private readonly deps: FailoverDeps) {
    this.sleep = deps.sleep ?? abortableSleep;
    this.random = deps.random ?? Math.random;
    this.defaultWaitMs = deps.rateLimitDefaultWaitMs ?? RATE_LIMIT_COOLDOWN.defaultMs;
  }

  async run<T>(
    input: FailoverInput,
    attempt: (spec: ModelSpec, call: CallContext) => Promise<T>,
  ): Promise<FailoverSuccess<T>> {
    const { plan, chaos, call } = input;
    if (plan.candidates.length === 0) {
      if (plan.skipped.length > 0 && plan.skipped.every((s) => CAPABILITY_REASONS.has(s.reason))) {
        throw new NoCapableModelError(plan.skipped);
      }
      throw this.nothingServed(input, input.attempts ?? [], false);
    }

    const deadline = new Deadline(input.deadlineMs, call.signal);
    const attempts = input.attempts ?? [];
    let lastError: ProviderError | undefined;
    let needContextAbove = 0;

    try {
      for (const spec of plan.candidates) {
        if (spec.contextWindow <= needContextAbove) continue; // §6.3: only a bigger window helps
        if (deadline.expired) break;
        const key = modelKey(spec.provider, spec.id);

        // Chaos: a synthetic 503 at the attempt boundary, before any network call.
        if (chaos.failProviders.has(spec.provider)) {
          attempts.push({
            provider: spec.provider,
            model: spec.id,
            outcome: 'chaos',
            ms: 0,
            retry: false,
          });
          lastError = new ProviderError(`${spec.provider} failed by X-Tomato-Chaos`, {
            provider: spec.provider,
            kind: 'server',
            status: 503,
            injected: true,
          });
          continue; // never retried, never counted (§6.7 isolation)
        }

        // Before the probe: a refused reservation must not hold the single
        // HALF-OPEN probe slot until it times out.
        if (input.reserve && !(await input.reserve(spec))) {
          attempts.push({
            provider: spec.provider,
            model: spec.id,
            outcome: 'budget',
            ms: 0,
            retry: false,
          });
          continue;
        }

        const halfOpen = input.status.get(key)?.state === 'half_open';
        if (halfOpen && !(await this.deps.health.tryAcquireProbe(key, spec.timeouts.totalMs))) {
          attempts.push({
            provider: spec.provider,
            model: spec.id,
            outcome: 'probe_busy',
            ms: 0,
            retry: false,
          });
          continue; // another request is probing this model right now
        }

        this.deps.retryBudget.recordRequest(spec.provider);
        for (let tryNo = 0; tryNo < 2; tryNo++) {
          const started = performance.now();
          const attemptCall = deadline.callFor(call);
          try {
            const value = await attempt(spec, attemptCall.call);
            const ms = performance.now() - started;
            attemptCall.succeeded(); // the deadline no longer applies to this response
            attempts.push({
              provider: spec.provider,
              model: spec.id,
              outcome: 'ok',
              ms,
              retry: tryNo > 0,
            });
            void this.deps.health.record(key, true).catch(() => undefined);
            this.deps.recordLatency(spec, input.latencyKind, ms);
            return {
              spec,
              value,
              attempts,
              fallbackUsed: spec.id !== plan.candidates[0]?.id,
            };
          } catch (error) {
            const ms = performance.now() - started;
            attemptCall.failed();
            if (error instanceof UpstreamAbortedError) {
              if (call.signal.aborted) throw error; // the client left: nobody to answer
              // Our own deadline fired during the attempt.
              attempts.push({
                provider: spec.provider,
                model: spec.id,
                outcome: 'deadline',
                ms,
                retry: tryNo > 0,
              });
              throw new AllProvidersFailedError(attempts, plan.skipped, true);
            }
            if (!(error instanceof ProviderError)) throw error;
            lastError = error;
            // A fallback may hide this failure from the client: keep the detail here.
            this.deps.logger?.warn(
              {
                requestId: call.requestId,
                provider: spec.provider,
                model: spec.id,
                kind: error.kind,
                status: error.status,
                upstreamBody: error.upstreamBody,
                retry: tryNo > 0,
              },
              'provider attempt failed',
            );
            attempts.push({
              provider: spec.provider,
              model: spec.id,
              outcome: error.kind,
              ...(error.status !== undefined && { status: error.status }),
              ...(error.retryAfterMs !== undefined && { retryAfterMs: error.retryAfterMs }),
              ms,
              retry: tryNo > 0,
            });

            const next = await this.decide(error, spec, key, tryNo, halfOpen, deadline);
            if (next === 'stop') throw error;
            if (next === 'next') break;
            // 'retry': loop again on the same model
          }
        }
        if (lastError?.kind === 'context_length') needContextAbove = spec.contextWindow;
      }
    } finally {
      deadline.dispose();
    }

    // Nothing served the request.
    if (lastError?.kind === 'context_length') throw lastError; // 400: too long for every model tried
    throw this.nothingServed(input, attempts, deadline.expired);
  }

  /**
   * 429 or 502 when no candidate served the request (§6.3, §7.2).
   * 429 budget_exceeded if every attempt was refused by the team's budget.
   * 429 providers_rate_limited only if EVERY candidate failed for provider capacity:
   * - every candidate was tried (none left untried, e.g. by the deadline),
   * - every attempt was a 429 (one 5xx, timeout, network error, chaos or
   *   busy probe anywhere keeps the 502),
   * - every model skipped for health was skipped for a 429 cooldown
   *   (an OPEN breaker means 5xx history: 502).
   * Retry-After = the shortest wait across those models: per model, the
   * Retry-After of its latest 429, or the time left in its cooldown.
   */
  private nothingServed(
    input: FailoverInput,
    attempts: AttemptRecord[],
    deadlineExceeded: boolean,
  ): ProvidersRateLimitedError | AllProvidersFailedError | BudgetExceededError {
    const { plan, status } = input;
    // Every candidate tried was refused by the team's own budget: their 429.
    if (!deadlineExceeded && attempts.length > 0 && attempts.every((a) => a.outcome === 'budget')) {
      return new BudgetExceededError(attempts, plan.skipped);
    }
    const healthSkips = plan.skipped.flatMap((s) =>
      HEALTH_REASONS.has(s.reason) && s.provider ? [{ ...s, provider: s.provider }] : [],
    );
    const allRateLimited =
      !deadlineExceeded &&
      attempts.length + healthSkips.length > 0 &&
      attempts.every((a) => a.outcome === 'rate_limit') &&
      plan.candidates.every((c) => attempts.some((a) => a.model === c.id)) &&
      healthSkips.every((s) => s.reason === 'cooling_down');
    if (!allRateLimited)
      return new AllProvidersFailedError(attempts, plan.skipped, deadlineExceeded);

    const waits: Array<{ ms: number; source: 'provider' | 'cooldown' }> = [];
    const latestPerModel = new Map<string, AttemptRecord>();
    for (const a of attempts) latestPerModel.set(`${a.provider}:${a.model}`, a);
    for (const a of latestPerModel.values()) {
      if (a.retryAfterMs !== undefined) waits.push({ ms: a.retryAfterMs, source: 'provider' });
    }
    for (const s of healthSkips) {
      const left = status.get(modelKey(s.provider, s.model))?.cooldownRemainingMs;
      if (left !== undefined) waits.push({ ms: left, source: 'cooldown' });
    }
    const shortest = waits.sort((x, y) => x.ms - y.ms)[0];
    return new ProvidersRateLimitedError(
      attempts,
      plan.skipped,
      shortest?.ms ?? this.defaultWaitMs,
      shortest?.source ?? 'default',
    );
  }

  /** What to do after a failed attempt (§6.3). Also updates shared health. */
  private async decide(
    error: ProviderError,
    spec: ModelSpec,
    key: string,
    tryNo: number,
    halfOpen: boolean,
    deadline: Deadline,
  ): Promise<'retry' | 'next' | 'stop'> {
    const { health, retryBudget, logger } = this.deps;
    switch (error.kind) {
      case 'bad_request':
        return 'stop'; // would fail everywhere: return the 400, spend nothing more

      case 'context_length':
        return 'next'; // the loop then only accepts models with a bigger window

      case 'rate_limit': {
        const wait = error.retryAfterMs ?? this.defaultWaitMs;
        const cooldown = clamp(wait, RATE_LIMIT_COOLDOWN.minMs, RATE_LIMIT_COOLDOWN.maxMs);
        void health.setCooldown(key, cooldown).catch(() => undefined);
        if (
          error.retryAfterMs !== undefined &&
          error.retryAfterMs <= RETRY_429_IF_WITHIN_MS &&
          tryNo === 0 &&
          !halfOpen &&
          deadline.remaining() > error.retryAfterMs &&
          retryBudget.tryRetry(spec.provider)
        ) {
          await this.sleep(error.retryAfterMs, deadline.signal);
          return 'retry';
        }
        return 'next';
      }

      case 'server':
      case 'timeout':
      case 'network': {
        void health.record(key, false).catch(() => undefined);
        const backoff = 100 + this.random() * 200; // 100-300 ms with jitter
        if (
          tryNo === 0 &&
          !halfOpen &&
          deadline.remaining() > backoff &&
          retryBudget.tryRetry(spec.provider)
        ) {
          await this.sleep(backoff, deadline.signal);
          return 'retry';
        }
        return 'next';
      }

      case 'auth': {
        // OUR key for this provider is broken: all its models are unusable.
        const keys = this.deps
          .modelsOfProvider(spec.provider)
          .map((m) => modelKey(m.provider, m.id));
        void health.forceOpen(keys).catch(() => undefined);
        logger?.error(
          { alert: true, provider: spec.provider, status: error.status },
          'provider rejected our API key: all its models are disabled until the breaker probes again',
        );
        return 'next';
      }

      case 'model_output':
      case 'unavailable':
        return 'next';
    }
  }
}

/**
 * The per-request deadline (§6.4). Each attempt gets its own AbortController
 * that fires on the client's signal or on the deadline. Once an attempt
 * succeeds the deadline is detached from it, so a long stream that started
 * in time is not cut off later.
 */
class Deadline {
  private readonly controller = new AbortController();
  private readonly timer: NodeJS.Timeout;
  private readonly endsAt: number;

  constructor(
    ms: number,
    private readonly clientSignal: AbortSignal,
  ) {
    this.endsAt = Date.now() + ms;
    this.timer = setTimeout(() => this.controller.abort(new Error('deadline exceeded')), ms);
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get expired(): boolean {
    return this.controller.signal.aborted;
  }

  remaining(): number {
    return Math.max(0, this.endsAt - Date.now());
  }

  callFor(call: CallContext) {
    const attempt = new AbortController();
    const onClient = () => attempt.abort(this.clientSignal.reason);
    const onDeadline = () => attempt.abort(this.controller.signal.reason);
    if (this.clientSignal.aborted) onClient();
    else this.clientSignal.addEventListener('abort', onClient, { once: true });
    if (this.controller.signal.aborted) onDeadline();
    else this.controller.signal.addEventListener('abort', onDeadline, { once: true });
    return {
      call: { ...call, signal: attempt.signal },
      /** Keep following the client (to stop a stream if they leave), drop the deadline. */
      succeeded: () => this.controller.signal.removeEventListener('abort', onDeadline),
      failed: () => {
        this.clientSignal.removeEventListener('abort', onClient);
        this.controller.signal.removeEventListener('abort', onDeadline);
      },
    };
  }

  dispose(): void {
    clearTimeout(this.timer);
  }
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The X-Tomato-Attempts value, e.g.
 * `groq/openai/gpt-oss-20b=chaos;gemini/gemini-3.1-flash-lite=ok`.
 * A same-model retry appears as a second entry for that model.
 */
export function formatAttempts(attempts: readonly AttemptRecord[]): string {
  return attempts.map((a) => `${a.provider}/${a.model}=${a.outcome}`).join(';');
}
