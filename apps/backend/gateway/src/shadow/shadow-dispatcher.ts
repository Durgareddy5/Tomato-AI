import { costOf, type UsageCharge } from '@tomato/core';
import { writeShadowCharge, type Queryable } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import {
  UpstreamAbortedError,
  type ChatRequest,
  type ModelSpec,
  type ProviderRegistry,
  type Usage,
} from '@tomato/providers';
import { tokensFromUsage } from '../billing/billing-session';
import { estimateTokens } from '../billing/estimate';
import type { PricingStore } from '../billing/pricing-store';
import type { RoutingPolicy } from '../routing/routing-policy.model';
import { agreementOf, type Answer } from './agreement';

/** One served answer, offered for shadowing after its response went out. */
export interface ShadowOffer {
  requestId: string;
  teamId: string;
  route: string | undefined;
  policy: RoutingPolicy;
  /** What the provider was sent (guardrails applied: tokenized, never raw PII). */
  request: ChatRequest;
  served: {
    provider: string;
    model: string;
    /** Provider time of the served answer, ms. */
    latencyMs: number | undefined;
    /** As the model wrote it (tokens, not restored values). */
    answer: Answer;
    /** Read when the result is written: the served charge is settled by then. */
    costInr: () => string | undefined;
  };
  /** The team allows previews (store_prompts). */
  keepPreviews: boolean;
}

export interface ShadowOptions {
  registry: ProviderRegistry;
  pricing: PricingStore;
  db: Queryable;
  logger: Logger;
  /** Shadow calls running at once; above it they queue. */
  maxConcurrency: number;
  /** Waiting shadow calls; above it new ones are dropped (shadow goes first under pressure). */
  maxQueue: number;
  /** Shadow calls started per minute, per gateway process. */
  perMinute: number;
  timeoutMs: number;
  /** Output cap for a candidate when the client set none: shadow cost stays bounded. */
  maxOutputTokens: number;
  random?: () => number;
  now?: () => number;
}

export interface ShadowStats {
  offered: number;
  sampled: number;
  dropped: number;
  completed: number;
  failed: number;
}

const PREVIEW_CHARS = 500;

/**
 * Shadow traffic (§11.3). Never on the hot path: offers arrive after the
 * response is sent, and everything here is bounded (sample, rate, queue,
 * concurrency, timeout) so a slow candidate cannot pile up work.
 *
 * - The candidate gets exactly what the served model got, without
 *   streaming; tool calls it makes are compared, never executed.
 * - Its cost is the platform's (ledger kind `shadow`, no team): shadow
 *   traffic never touches a team's budget or rate limit.
 * - A failed write is logged and dropped: shadow results are evidence for
 *   a routing decision, not money or audit.
 */
export class ShadowDispatcher {
  private readonly queue: ShadowOffer[] = [];
  private running = 0;
  private windowStart = 0;
  private startedInWindow = 0;
  private closing = false;
  private readonly inFlight = new Set<Promise<void>>();
  private readonly random: () => number;
  private readonly now: () => number;
  readonly stats: ShadowStats = { offered: 0, sampled: 0, dropped: 0, completed: 0, failed: 0 };

  constructor(private readonly o: ShadowOptions) {
    this.random = o.random ?? Math.random;
    this.now = o.now ?? Date.now;
  }

  /** The policy's shadow entry, if any: candidate and sample share (0-100). */
  static candidateOf(policy: RoutingPolicy) {
    return policy.entries.find((e) => e.role === 'shadow');
  }

  /** Never throws, never waits. */
  offer(offer: ShadowOffer): void {
    const candidate = ShadowDispatcher.candidateOf(offer.policy);
    if (!candidate || this.closing) return;
    // The same model again tells nothing.
    if (candidate.model === offer.served.model) return;
    this.stats.offered++;
    if (this.random() * 100 >= candidate.weight) return;
    this.stats.sampled++;
    if (this.queue.length >= this.o.maxQueue) {
      this.stats.dropped++;
      return;
    }
    this.queue.push(offer);
    this.pump();
  }

  /** Stops taking offers and waits for the calls already running (shutdown). */
  async close(): Promise<void> {
    this.closing = true;
    this.queue.length = 0;
    await Promise.allSettled([...this.inFlight]);
  }

  private pump(): void {
    while (this.running < this.o.maxConcurrency && this.queue.length > 0) {
      const now = this.now();
      if (now - this.windowStart >= 60_000) {
        this.windowStart = now;
        this.startedInWindow = 0;
      }
      if (this.startedInWindow >= this.o.perMinute) {
        // Over this minute's share: what waits is dropped, not delayed.
        this.stats.dropped += this.queue.length;
        this.queue.length = 0;
        return;
      }
      const offer = this.queue.shift()!;
      this.startedInWindow++;
      this.running++;
      const done = this.run(offer)
        .catch((error: unknown) => {
          this.stats.failed++;
          this.o.logger.warn(
            { err: error, requestId: offer.requestId },
            'shadow call not recorded',
          );
        })
        .finally(() => {
          this.running--;
          this.inFlight.delete(done);
          this.pump();
        });
      this.inFlight.add(done);
    }
  }

  private async run(offer: ShadowOffer): Promise<void> {
    const entry = ShadowDispatcher.candidateOf(offer.policy)!;
    const spec = this.o.registry.catalog.get(entry.model);
    const adapter = spec && this.o.registry.get(spec.provider);
    const base = {
      requestId: offer.requestId,
      teamId: offer.teamId,
      route: offer.route ?? null,
      policyId: offer.policy.id,
      served: offer.served,
      candidateProvider: entry.provider,
      candidateModel: entry.model,
      keepPreviews: offer.keepPreviews,
    };
    if (!spec || !adapter) {
      // Not configured on this gateway (no key): nothing to call.
      await this.save({ ...base, status: 'error', error: 'not_configured' });
      return;
    }

    const request: ChatRequest = { ...offer.request, model: spec.id, stream: false };
    delete request.stream_options;
    if (request.max_tokens === undefined && request.max_completion_tokens === undefined) {
      request.max_completion_tokens = this.o.maxOutputTokens;
    }
    const started = performance.now();
    let completion;
    try {
      ({ completion } = await adapter.complete(spec, request, {
        signal: AbortSignal.timeout(this.o.timeoutMs),
        teamId: offer.teamId,
        requestId: offer.requestId,
        completionId: `shadow-${offer.requestId}`,
        created: Math.floor(this.now() / 1000),
      }));
    } catch (error) {
      // The only abort here is our own SHADOW_TIMEOUT_MS signal: report it as a
      // timeout, the platform's word for it, not the adapter's error class name.
      const kind =
        error instanceof UpstreamAbortedError
          ? 'timeout'
          : ((error as { kind?: string }).kind ?? (error as Error).name ?? 'error');
      await this.save({
        ...base,
        status: 'error',
        error: String(kind).slice(0, 64),
        latencyMs: performance.now() - started,
      });
      return;
    }
    const latencyMs = performance.now() - started;
    const message = completion.choices[0]?.message;
    const answer: Answer = {
      content: message?.content ?? null,
      toolCalls: (message?.tool_calls ?? []).map((t) => ({
        name: t.function.name,
        arguments: t.function.arguments,
      })),
    };
    const charge = await this.chargeOf(spec, request, completion.usage, answer);
    if (charge) await writeShadowCharge(this.o.db, offer.requestId, charge, new Date(this.now()));
    await this.save({
      ...base,
      status: 'ok',
      latencyMs,
      answer,
      agreement: agreementOf(offer.served.answer, answer),
      ...(charge && {
        promptTokens: charge.promptTokens,
        completionTokens: charge.completionTokens,
        costInr: charge.costInr,
      }),
    });
    this.stats.completed++;
  }

  /** The platform's charge for the call, at the price in force; none if the model has no price. */
  private async chargeOf(
    spec: ModelSpec,
    request: ChatRequest,
    usage: Usage | undefined,
    answer: Answer,
  ): Promise<UsageCharge | undefined> {
    let version;
    try {
      version = this.o.pricing.priceAt(spec, this.now());
    } catch {
      return undefined;
    }
    let tokens = usage ? tokensFromUsage(usage) : undefined;
    const estimated = tokens === undefined;
    tokens ??= await estimateTokens(request, answer.content ?? '');
    const cost = costOf(version.price, tokens);
    return {
      provider: spec.provider,
      model: spec.id,
      pricingId: version.id,
      usdInrRate: version.price.usdInrRate,
      promptTokens: tokens.promptTokens,
      cachedTokens: tokens.cachedPromptTokens,
      completionTokens: tokens.completionTokens,
      reasoningTokens: 0,
      costUsd: cost.usd,
      costInr: cost.inr,
      estimated,
    };
  }

  private async save(r: {
    requestId: string;
    teamId: string;
    route: string | null;
    policyId: string;
    served: ShadowOffer['served'];
    candidateProvider: string;
    candidateModel: string;
    keepPreviews: boolean;
    status: 'ok' | 'error';
    error?: string;
    latencyMs?: number;
    answer?: Answer;
    agreement?: { score: number; kind: string };
    promptTokens?: number;
    completionTokens?: number;
    costInr?: string;
  }): Promise<void> {
    const preview = (a: Answer | undefined) => (r.keepPreviews && a ? previewOf(a) : null);
    await this.o.db.query(
      `INSERT INTO platform.shadow_results
         (request_id, team_id, route, policy_id, served_provider, served_model, served_latency_ms,
          served_cost_inr, candidate_provider, candidate_model, status, error, latency_ms,
          prompt_tokens, completion_tokens, cost_inr, agreement, agreement_kind,
          served_preview, candidate_preview)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
       ON CONFLICT (request_id) DO NOTHING`,
      [
        r.requestId,
        r.teamId,
        r.route,
        r.policyId,
        r.served.provider,
        r.served.model,
        r.served.latencyMs ?? null,
        r.served.costInr() ?? null,
        r.candidateProvider,
        r.candidateModel,
        r.status,
        r.error ?? null,
        r.latencyMs ?? null,
        r.promptTokens ?? null,
        r.completionTokens ?? null,
        r.costInr ?? null,
        r.agreement?.score ?? null,
        r.agreement?.kind ?? null,
        r.status === 'ok' ? preview(r.served.answer) : null,
        preview(r.answer),
      ],
    );
  }
}

function previewOf(a: Answer): string {
  const text = a.content ?? a.toolCalls.map((t) => `${t.name}(${t.arguments})`).join('\n');
  return text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text;
}
