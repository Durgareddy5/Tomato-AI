import { costOf, Errors, toMicroInr } from '@tomato/core';
import {
  ProviderError,
  type CallContext,
  type ChatCompletion,
  type ChatCompletionChunk,
  type ChatRequest,
  type ModelSpec,
  type ProviderRegistry,
  type ProviderStream,
  type Usage,
} from '@tomato/providers';
import {
  planAffordable,
  type AffordableAttempt,
  type CapSource,
} from '../../billing/affordability';
import { tokensFromUsage } from '../../billing/billing-session';
import { BudgetExceededError } from '../../billing/budget-errors';
import { estimateTokens } from '../../billing/estimate';
import { inputTokenUpperBound } from '../../billing/input-bound';
import type { OutputCaps } from '../../billing/output-caps';
import type { PriceVersion, PricingStore } from '../../billing/pricing-store';
import { repairInstruction } from '../../guardrails/json-schema/json-output';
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
import type { RoutingPolicy } from '../../routing/routing-policy.model';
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
  /** The output cap sent upstream for the model that answered. */
  maxTokens: number;
  capSource: CapSource;
  /** The price the answer is charged at (fixed when it was routed). */
  price: PriceVersion;
}

export type RepairResult =
  | { outcome: 'attempted'; completion: ChatCompletion }
  | { outcome: 'failed' | 'skipped_budget' | 'not_possible' };

export interface ChatServiceDeps {
  registry: ProviderRegistry;
  policies: PolicyStore;
  health: HealthStore;
  executor: FailoverExecutor;
  latencyP50: (spec: ModelSpec, kind: LatencyKind) => number | undefined;
  pricing: PricingStore;
  caps: OutputCaps;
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
    const served = await this.serve(req, call, ctx, routing, 'total', (spec, c, capped) =>
      this.adapterFor(spec).complete(spec, capped, c),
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
    const served = await this.serve(req, call, ctx, routing, 'ttft', async (spec, c, capped) => {
      const stream = await this.adapterFor(spec).stream(spec, capped, c);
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

  /**
   * The one JSON-schema repair attempt (§8.4): the same model, the same
   * price, the conversation plus its invalid answer plus the problems found.
   *
   * Budget: one reservation per request, sized absolutely, so before the
   * repair it is set to the first answer's actual cost plus the repair's
   * upper bound. If that does not fit, there is no repair (the team's
   * budget is never overspent for it). Both calls are charged together, as
   * one ledger row: their usage is summed, at the same price.
   *
   * `request` is what went upstream the first time (PII tokenized).
   */
  async repairJson(
    served: Served<{ completion: ChatCompletion }>,
    request: ChatRequest,
    errors: readonly string[],
    call: CallContext,
    ctx: RequestContext,
  ): Promise<RepairResult> {
    const billing = ctx.billing;
    if (!billing) throw new Error('the admission middleware must run before ChatService');
    const { spec } = served;
    const previous = served.value.completion;
    const first = tokensFromUsage(previous.usage);
    if (!first) return { outcome: 'not_possible' }; // the first cost is unknown: cannot size the budget

    const repairRequest: ChatRequest = {
      ...withCap(request, served),
      messages: [
        ...request.messages,
        { role: 'assistant', content: previous.choices[0]?.message.content ?? '' },
        { role: 'user', content: repairInstruction(errors) },
      ],
    };
    const price = served.price.price;
    const afford = planAffordable({
      candidates: [spec],
      request: repairRequest,
      inputTokens: inputTokenUpperBound(repairRequest),
      headroom: billing.admission.headroom,
      caps: this.deps.caps,
      priceOf: () => price,
    });
    const attempt = afford.attempts[0];
    if (!attempt) return { outcome: 'skipped_budget' };
    try {
      const fits = await billing.reserve(
        {
          ...attempt,
          reserveMicroInr: toMicroInr(costOf(price, first).inrUnits) + attempt.reserveMicroInr,
          reserveTokens: first.promptTokens + first.completionTokens + attempt.reserveTokens,
        },
        spec,
      );
      if (!fits) return { outcome: 'skipped_budget' };
    } catch {
      return { outcome: 'skipped_budget' }; // the budget cannot be checked: no unchecked spend
    }

    const t = performance.now();
    try {
      const { completion: repaired } = await this.adapterFor(spec).complete(
        spec,
        withCap(repairRequest, attempt),
        call,
      );
      ctx.outcome.usage = await addUsage(previous.usage, repaired, repairRequest);
      ctx.outcome.finishReason = repaired.choices[0]?.finish_reason ?? null;
      return { outcome: 'attempted', completion: repaired };
    } catch {
      return { outcome: 'failed' }; // the first answer still goes back, flagged invalid
    } finally {
      const ms = performance.now() - t;
      ctx.timings.repair = ms;
      // Provider time, not gateway overhead.
      ctx.timings.provider = (ctx.timings.provider ?? 0) + ms;
    }
  }

  /** The routing policy that applies to this team and route (the cache fingerprints it, §9.6). */
  policyFor(teamId: string, route: string | undefined): RoutingPolicy {
    return this.deps.policies.resolve(teamId, route);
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
    /** `request` is the client's, with this candidate's output cap applied. */
    attempt: (spec: ModelSpec, call: CallContext, request: ChatRequest) => Promise<T>,
  ): Promise<Served<T>> {
    const { registry, policies, health, executor, pricing, caps } = this.deps;
    const billing = ctx.billing;
    if (!billing) throw new Error('the admission middleware must run before ChatService');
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

    // Budget (§7.2): which candidates the team can afford, and at what cap.
    // Full cap first; lowered caps after; the unaffordable are skipped.
    const afford = planAffordable({
      candidates: plan.candidates,
      request: req,
      inputTokens: inputTokenUpperBound(req),
      headroom: billing.admission.headroom,
      caps,
      priceOf: (spec) => pricing.priceAt(spec, nowMs).price,
    });
    const capFor = new Map(afford.attempts.map((a) => [a.spec.id, a]));
    const budgetPlan: RoutePlan = {
      ...plan,
      candidates: afford.attempts.map((a) => a.spec),
      skipped: [
        ...plan.skipped,
        ...afford.unaffordable.map((s) => ({
          model: s.id,
          provider: s.provider,
          reason: 'budget' as const,
        })),
      ],
    };
    if (budgetPlan.skipped.length > 0) ctx.outcome.skipped = budgetPlan.skipped;
    if (plan.candidates.length > 0 && budgetPlan.candidates.length === 0) {
      throw new BudgetExceededError([], budgetPlan.skipped);
    }

    const attempts: AttemptRecord[] = [];
    const input: FailoverInput = {
      attempts,
      plan: budgetPlan,
      reserve: (spec) => billing.reserve(capFor.get(spec.id)!, spec),
      status,
      chaos: routing.chaos,
      call,
      deadlineMs: policy.timeoutMs,
      latencyKind,
    };
    t = performance.now();
    try {
      const served = await executor.run(input, (spec, c) =>
        attempt(spec, c, withCap(req, capFor.get(spec.id)!)),
      );
      const cap = capFor.get(served.spec.id)!;
      const price = pricing.priceAt(served.spec, nowMs);
      billing.served(served.spec, price, withCap(req, cap));
      Object.assign(ctx.outcome, {
        provider: served.spec.provider,
        model: served.spec.id,
        fallback: served.fallbackUsed,
        maxTokens: { value: cap.maxTokens, source: cap.capSource },
      });
      return {
        ...served,
        plan: budgetPlan,
        maxTokens: cap.maxTokens,
        capSource: cap.capSource,
        price,
      };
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

/**
 * The request sent for one candidate: the client's own cap untouched, or
 * our default / lowered cap as max_completion_tokens (§7.2). Every attempt
 * then has an output bound, so its reservation is an upper bound.
 */
function withCap(
  req: ChatRequest,
  cap: Pick<AffordableAttempt, 'capSource' | 'maxTokens'>,
): ChatRequest {
  return cap.capSource === 'client' ? req : { ...req, max_completion_tokens: cap.maxTokens };
}

/**
 * Usage of the first answer plus its repair, charged as one. If the repair's
 * own usage is missing, its tokens are estimated (o200k), never left out.
 */
async function addUsage(
  first: Usage,
  repaired: ChatCompletion,
  request: ChatRequest,
): Promise<Usage> {
  const second =
    tokensFromUsage(repaired.usage) ??
    (await estimateTokens(request, repaired.choices[0]?.message.content ?? ''));
  const reasoning =
    (first.completion_tokens_details?.reasoning_tokens ?? 0) +
    (tokensFromUsage(repaired.usage)
      ? (repaired.usage.completion_tokens_details?.reasoning_tokens ?? 0)
      : 0);
  const prompt = first.prompt_tokens + second.promptTokens;
  const completion = first.completion_tokens + second.completionTokens;
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
    prompt_tokens_details: {
      cached_tokens: (first.prompt_tokens_details?.cached_tokens ?? 0) + second.cachedPromptTokens,
    },
    ...(reasoning > 0 && { completion_tokens_details: { reasoning_tokens: reasoning } }),
  };
}

/** Breaker state + 429 cooldown -> what the router needs to know. */
function toModelHealth(status: ModelStatus | undefined): ModelHealth {
  if (!status) return 'healthy';
  if (status.state === 'open') return 'open';
  if (status.coolingDown) return 'cooling_down';
  if (status.state === 'half_open') return 'half_open';
  return 'healthy';
}
