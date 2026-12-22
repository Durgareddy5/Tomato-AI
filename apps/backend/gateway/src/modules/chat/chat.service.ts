import { Errors } from '@tomato/core';
import {
  ProviderError,
  type CallContext,
  type ChatCompletion,
  type ChatCompletionChunk,
  type ChatRequest,
  type ModelSpec,
  type ProviderRegistry,
  type ProviderStream,
} from '@tomato/providers';
import type { PricingStore } from '../../billing/pricing-store';
import type { RequestContext } from '../../common/middlewares/request-context';
import { modelKey, type HealthStore, type ModelStatus } from '../../resilience/breaker-store';
import {
  ProvidersRateLimitedError,
  type AttemptRecord,
  type FailoverExecutor,
  type FailoverInput,
  type FailoverSuccess,
} from '../../resilience/failover';
import type { LatencyKind } from '../../routing/latency-stats';
import type { PolicyStore } from '../../routing/policy-store';
import { planRoute, type ModelHealth, type RoutePlan } from '../../routing/router';
import type { RoutingHeaders } from './chat.headers';

export interface StartedStream {
  spec: ModelSpec;
  stream: ProviderStream;
  iterator: AsyncIterator<ChatCompletionChunk>;
  /** Already pulled: proves the provider is really answering before we send 200. */
  first: IteratorResult<ChatCompletionChunk>;
}

export interface Served<T> extends FailoverSuccess<T> {
  plan: RoutePlan;
}

export interface ChatServiceDeps {
  registry: ProviderRegistry;
  policies: PolicyStore;
  health: HealthStore;
  executor: FailoverExecutor;
  latencyP50: (spec: ModelSpec, kind: LatencyKind) => number | undefined;
  pricing: PricingStore;
  now?: () => Date;
}

/**
 * Domain logic of a chat completion, free of HTTP details (§5, §6):
 * policy -> health snapshot -> route plan -> failover over the candidates.
 */
export class ChatService {
  private readonly now: () => Date;

  constructor(private readonly deps: ChatServiceDeps) {
    this.now = deps.now ?? (() => new Date());
  }

  async complete(
    req: ChatRequest,
    call: CallContext,
    ctx: RequestContext,
    routing: RoutingHeaders,
  ): Promise<Served<{ completion: ChatCompletion; droppedParams: string[] }>> {
    ctx.outcome.stream = false;
    const served = await this.serve(req, call, ctx, routing, 'total', (spec, c) =>
      this.adapterFor(spec).complete(spec, req, c),
    );
    ctx.timings.provider = ctx.timings.failover ?? 0;
    ctx.outcome.usage = served.value.completion.usage;
    ctx.outcome.finishReason = served.value.completion.choices[0]?.finish_reason ?? null;
    return served;
  }

  /**
   * An attempt succeeds only when the first chunk has arrived: until then
   * nothing was sent to the client, so another model can still take over.
   */
  async startStream(
    req: ChatRequest,
    call: CallContext,
    ctx: RequestContext,
    routing: RoutingHeaders,
  ): Promise<Served<StartedStream>> {
    ctx.outcome.stream = true;
    const served = await this.serve(req, call, ctx, routing, 'ttft', async (spec, c) => {
      const stream = await this.adapterFor(spec).stream(spec, req, c);
      const iterator = stream[Symbol.asyncIterator]();
      try {
        const first = await iterator.next();
        return { spec, stream, iterator, first };
      } catch (error) {
        await iterator.return?.().catch(() => undefined); // free the socket before the next try
        throw error;
      }
    });
    ctx.timings.provider_ttft = ctx.timings.failover ?? 0;
    return served;
  }

  /** A stream that failed after its first chunk still says something about the model's health. */
  recordStreamFailure(spec: ModelSpec, error: unknown): void {
    if (error instanceof ProviderError && error.countsTowardBreaker && !error.injected) {
      void this.deps.health.record(modelKey(spec.provider, spec.id), false).catch(() => undefined);
    }
  }

  private async serve<T>(
    req: ChatRequest,
    call: CallContext,
    ctx: RequestContext,
    routing: RoutingHeaders,
    latencyKind: LatencyKind,
    attempt: (spec: ModelSpec, call: CallContext) => Promise<T>,
  ): Promise<Served<T>> {
    const { registry, policies, health, executor, pricing } = this.deps;
    const nowMs = this.now().getTime();
    let t = performance.now();
    const policy = policies.resolve(call.teamId, routing.route);
    const models = registry.catalog.list();
    // One store call for every model: a single Redis round trip (§6.8).
    const status = await health.snapshot(models.map((m) => modelKey(m.provider, m.id)));
    const plan = planRoute({
      request: req,
      policy,
      catalog: registry.catalog,
      health: (spec) => toModelHealth(status.get(modelKey(spec.provider, spec.id))),
      latencyP50: this.deps.latencyP50,
      priceOf: (spec) => pricing.priceAt(spec, nowMs).price,
      pinned: routing.pinned,
    });
    ctx.timings.routing = performance.now() - t;

    Object.assign(ctx.outcome, {
      requestedModel: req.model,
      policyId: policy.id,
      routingReason: plan.reason,
      ...(plan.skipped.length > 0 && { skipped: plan.skipped }),
      ...(routing.route && { route: routing.route }),
      ...(routing.pinned && { pinned: true }),
      ...(routing.chaos.failProviders.size > 0 && { chaos: [...routing.chaos.failProviders] }),
      ...(routing.chaos.ignored.length > 0 && { chaosIgnored: routing.chaos.ignored }),
    });

    const attempts: AttemptRecord[] = [];
    const input: FailoverInput = {
      attempts,
      plan,
      status,
      chaos: routing.chaos,
      call,
      deadlineMs: policy.timeoutMs,
      latencyKind,
    };
    t = performance.now();
    try {
      const served = await executor.run(input, attempt);
      Object.assign(ctx.outcome, {
        provider: served.spec.provider,
        model: served.spec.id,
        fallback: served.fallbackUsed,
      });
      return { ...served, plan };
    } catch (error) {
      if (error instanceof ProvidersRateLimitedError) {
        ctx.outcome.providersRateLimited = {
          retryAfterMs: error.retryAfterMs,
          waitSource: error.waitSource,
        };
      }
      throw error;
    } finally {
      ctx.timings.failover = performance.now() - t;
      if (attempts.length > 0) ctx.outcome.attempts = attempts;
    }
  }

  private adapterFor(spec: ModelSpec) {
    const adapter = this.deps.registry.get(spec.provider);
    if (!adapter) throw Errors.internal(`Provider ${spec.provider} is not configured.`);
    return adapter;
  }
}

/** Breaker state + 429 cooldown -> what the router needs to know. */
function toModelHealth(status: ModelStatus | undefined): ModelHealth {
  if (!status) return 'healthy';
  if (status.state === 'open') return 'open';
  if (status.coolingDown) return 'cooling_down';
  if (status.state === 'half_open') return 'half_open';
  return 'healthy';
}
