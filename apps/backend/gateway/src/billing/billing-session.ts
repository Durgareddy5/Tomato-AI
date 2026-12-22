import { costOf, toMicroInr, type BillableTokens } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { ChatRequest, ModelSpec, Usage } from '@tomato/providers';
import type { AffordableAttempt, BudgetHeadroom } from './affordability';
import { BUDGET_PERIODS, type BudgetUsage, type TeamBudgets } from './budget-limits';
import type { BudgetStore, RateLimitState } from './budget-store';
import { estimateTokens } from './estimate';
import type { BudgetPeriods } from './periods';
import type { PriceVersion } from './pricing-store';

/**
 * A reservation outlives its upstream call by this much before it is
 * presumed dead (gateway crash) and released by the next admit (§7.2).
 */
export const RESERVATION_GRACE_MS = 5 * 60_000;

/**
 * If the handler never reports that it finished (a bug), settle anyway this
 * long after the response ended, with what is known. Longer than any
 * model's total timeout, so a working handler always finishes first.
 */
const HANDLER_GRACE_MS = 150_000;

export interface Admission {
  admittedAtMs: number;
  /** The IST periods the request is charged to, fixed at admission. */
  periods: BudgetPeriods;
  budgets: TeamBudgets;
  usage: BudgetUsage;
  headroom: BudgetHeadroom;
  rateLimit: RateLimitState;
}

/** What settle did, for the request log and the trace. Strings only: logs are JSON. */
export interface BillingOutcome {
  /**
   * settled: charged (and any reservation released); released: nothing
   * served, the reservation was given back; nothing: no reservation, no
   * charge; already_settled: a duplicate settle changed nothing;
   * failed: the store could not be reached (reconciled later, §7.2).
   */
  status: 'settled' | 'released' | 'nothing' | 'already_settled' | 'failed';
  pricingId?: string;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  costUsd?: string;
  costInr?: string;
  /** Provider usage was missing: tokens are an o200k estimate. */
  estimated?: boolean;
}

/** The parts of the request outcome the session reads and writes. */
export interface BillingOutcomeHolder {
  usage?: Usage;
  billing?: BillingOutcome;
}

interface Charge {
  version: PriceVersion;
  tokens: BillableTokens;
  usd: string;
  inr: string;
  microInr: bigint;
  estimated: boolean;
}

/**
 * One request's budget state (§7.2): created by the admission middleware,
 * reserved per attempt by the chat service, and settled exactly once when
 * BOTH the response has ended and the handler has finished. Only then is the
 * usage final: on a client disconnect the response "ends" while the handler
 * is still collecting what the stream produced.
 */
export class BillingSession {
  /** What is reserved for this request right now. */
  private reservedFor: AffordableAttempt | undefined;
  /** True once the store actually holds a reservation (teams without limits skip it). */
  private heldInStore = false;
  private servedWith: { spec: ModelSpec; version: PriceVersion; request: ChatRequest } | undefined;
  /** For streams: the text sent so far (estimate input if usage never arrives). */
  completionText: (() => string) | undefined;

  private handlerFinished = false;
  private responseFinished = false;
  private settling: Promise<void> | undefined;
  private resolveDone!: () => void;
  private readonly done = new Promise<void>((resolve) => (this.resolveDone = resolve));

  constructor(
    readonly ids: { teamId: string; keyId: string; requestId: string },
    readonly admission: Admission,
    private readonly store: BudgetStore,
    private readonly outcome: BillingOutcomeHolder,
    private readonly logger: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /** Whether any ₹ or token limit applies. Without one there is nothing to reserve against. */
  get limited(): boolean {
    return BUDGET_PERIODS.some((p) => {
      const limit = this.admission.budgets[p];
      return limit !== null && (limit.limitMicroInr !== null || limit.limitTokens !== null);
    });
  }

  /**
   * Sets this request's reservation to what `attempt` needs (the first
   * candidate, or a fallback: the amount is replaced, never added).
   * false = it no longer fits (others spent the money since admission).
   */
  async reserve(attempt: AffordableAttempt, spec: ModelSpec): Promise<boolean> {
    if (this.limited) {
      const ok = await this.store.reserve({
        teamId: this.ids.teamId,
        requestId: this.ids.requestId,
        microInr: attempt.reserveMicroInr,
        tokens: attempt.reserveTokens,
        expiresAtMs: this.now() + spec.timeouts.totalMs + RESERVATION_GRACE_MS,
        budgets: this.admission.budgets,
        periods: this.admission.periods,
      });
      if (!ok) return false;
      this.heldInStore = true;
    }
    this.reservedFor = attempt;
    return true;
  }

  /** The reservation in force (undefined until the first successful reserve). */
  get reserved(): AffordableAttempt | undefined {
    return this.reservedFor;
  }

  /** A model answered: it is charged at `version`, the price in force when it was routed. */
  served(spec: ModelSpec, version: PriceVersion, request: ChatRequest): void {
    this.servedWith = { spec, version, request };
  }

  /** Called once the route handler has returned or thrown. */
  handlerDone(): void {
    this.handlerFinished = true;
    this.maybeSettle();
  }

  /**
   * Called by the request finalizer. Resolves when settle has run (or was
   * not needed); never rejects, so the finalizer can always log afterwards.
   */
  responseEnded(): Promise<void> {
    this.responseFinished = true;
    if (!this.handlerFinished) {
      setTimeout(() => {
        if (this.handlerFinished) return;
        this.logger.error(
          { requestId: this.ids.requestId },
          'handler did not finish: settling with what is known',
        );
        this.handlerDone();
      }, HANDLER_GRACE_MS).unref();
    }
    this.maybeSettle();
    return this.done;
  }

  private maybeSettle(): void {
    if (!this.handlerFinished || !this.responseFinished || this.settling) return;
    this.settling = this.settle()
      .catch((error: unknown) => {
        this.outcome.billing = { ...this.outcome.billing, status: 'failed' };
        this.logger.error(
          { err: error, requestId: this.ids.requestId, teamId: this.ids.teamId },
          'budget settle failed: the reservation expires and reconciliation corrects the counters',
        );
      })
      .finally(() => this.resolveDone());
  }

  private async settle(): Promise<void> {
    const charge = this.servedWith ? await this.charge(this.servedWith) : undefined;
    if (charge) {
      this.outcome.billing = {
        status: 'settled',
        pricingId: charge.version.id,
        ...charge.tokens,
        costUsd: charge.usd,
        costInr: charge.inr,
        estimated: charge.estimated,
      };
    }
    if (!charge && !this.heldInStore) {
      this.outcome.billing = { status: 'nothing' };
      return;
    }
    const fresh = await this.store.settle({
      teamId: this.ids.teamId,
      requestId: this.ids.requestId,
      microInr: charge?.microInr ?? 0n,
      tokens: charge ? charge.tokens.promptTokens + charge.tokens.completionTokens : 0,
      periods: this.admission.periods,
    });
    const status = !fresh ? 'already_settled' : charge ? 'settled' : 'released';
    this.outcome.billing = { ...this.outcome.billing, status };
  }

  /** Provider usage when there is any; else an o200k estimate of what was sent and streamed. */
  private async charge(served: NonNullable<BillingSession['servedWith']>): Promise<Charge> {
    let tokens = this.outcome.usage ? tokensFromUsage(this.outcome.usage) : undefined;
    const estimated = tokens === undefined;
    tokens ??= await estimateTokens(served.request, this.completionText?.() ?? '');
    const cost = costOf(served.version.price, tokens);
    return {
      version: served.version,
      tokens,
      usd: cost.usd,
      inr: cost.inr,
      microInr: toMicroInr(cost.inrUnits),
      estimated,
    };
  }
}

/**
 * The provider's counts, as normalized by the adapters (§7.3): reasoning
 * tokens are inside completion_tokens; cached tokens are part of
 * prompt_tokens. undefined if the numbers are unusable (then we estimate).
 */
export function tokensFromUsage(usage: Usage): BillableTokens | undefined {
  const prompt = usage.prompt_tokens;
  const completion = usage.completion_tokens;
  const cached = usage.prompt_tokens_details?.cached_tokens ?? 0;
  const valid = (n: number) => Number.isSafeInteger(n) && n >= 0;
  if (!valid(prompt) || !valid(completion) || !valid(cached)) return undefined;
  return {
    promptTokens: prompt,
    cachedPromptTokens: Math.min(cached, prompt),
    completionTokens: completion,
  };
}
