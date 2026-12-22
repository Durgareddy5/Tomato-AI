import {
  costOf,
  Errors,
  toMicroInr,
  type BillableTokens,
  type BudgetPeriods,
  type UsageCharge,
  type UsageEvent,
} from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { ChatRequest, ModelSpec, Usage } from '@tomato/providers';
import type { AffordableAttempt, BudgetHeadroom } from './affordability';
import { hasLimits, type BudgetUsage, type TeamBudgets } from './budget-limits';
import {
  settleEvent,
  type BudgetStore,
  type RateLimitState,
  type SettleInput,
} from './budget-store';
import { estimateTokens } from './estimate';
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
   * ledger_direct: the store (Redis) could not be reached, so the charge
   * was written straight to the Postgres ledger, and reconciliation brings
   * the Redis counters up to it (§7.2);
   * failed: neither could be reached; the reservation expires by itself.
   */
  status: 'settled' | 'released' | 'nothing' | 'already_settled' | 'ledger_direct' | 'failed';
  pricingId?: string;
  promptTokens?: number;
  cachedPromptTokens?: number;
  completionTokens?: number;
  /** Part of completionTokens (§7.3), as recorded in the ledger. */
  reasoningTokens?: number;
  costUsd?: string;
  costInr?: string;
  /** Provider usage was missing: tokens are an o200k estimate. */
  estimated?: boolean;
}

/**
 * Writes a settle event straight to the Postgres ledger: the fallback when
 * Redis cannot be reached (§7.2). Idempotent, so it is harmless if Redis
 * did apply the settle before the connection broke.
 */
export type LedgerFallback = (event: UsageEvent) => Promise<void>;

/** The parts of the request outcome the session reads and writes. */
export interface BillingOutcomeHolder {
  usage?: Usage;
  billing?: BillingOutcome;
}

interface Charge {
  /** Exactly what the ledger row will hold (the usage event's `charge`). */
  ledger: UsageCharge;
  tokens: BillableTokens;
  microInr: bigint;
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
  /**
   * True once the store may hold a reservation for this request (teams
   * without limits skip it). Also set when a reserve call failed: Redis may
   * have applied it before the connection broke, and a release is harmless.
   */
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
    private readonly ledgerFallback?: LedgerFallback,
  ) {}

  /** Whether any ₹ or token limit applies. Without one there is nothing to reserve against. */
  get limited(): boolean {
    return hasLimits(this.admission.budgets);
  }

  /**
   * Sets this request's reservation to what `attempt` needs (the first
   * candidate, or a fallback: the amount is replaced, never added).
   * false = it no longer fits (others spent the money since admission).
   * Throws 503 budget_unavailable if the store cannot be reached: a team
   * with a budget is never served unchecked (fail closed).
   */
  async reserve(attempt: AffordableAttempt, spec: ModelSpec): Promise<boolean> {
    if (this.limited) {
      let ok: boolean;
      try {
        ok = await this.store.reserve({
          ...this.ids,
          microInr: attempt.reserveMicroInr,
          tokens: attempt.reserveTokens,
          expiresAtMs: this.now() + spec.timeouts.totalMs + RESERVATION_GRACE_MS,
          budgets: this.admission.budgets,
          periods: this.admission.periods,
        });
      } catch (error) {
        this.heldInStore = true;
        this.logger.warn(
          { err: error, requestId: this.ids.requestId, teamId: this.ids.teamId },
          'budget store unavailable during reserve: refusing the request (fail closed)',
        );
        throw Errors.budgetUnavailable();
      }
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
        pricingId: charge.ledger.pricingId,
        ...charge.tokens,
        reasoningTokens: charge.ledger.reasoningTokens,
        costUsd: charge.ledger.costUsd,
        costInr: charge.ledger.costInr,
        estimated: charge.ledger.estimated,
      };
    }
    if (!charge && !this.heldInStore) {
      this.outcome.billing = { status: 'nothing' };
      return;
    }
    const input: SettleInput = {
      ...this.ids,
      requestAtMs: this.admission.admittedAtMs,
      reserved: this.heldInStore,
      microInr: charge?.microInr ?? 0n,
      tokens: charge ? charge.tokens.promptTokens + charge.tokens.completionTokens : 0,
      ...(charge && { charge: charge.ledger }),
      periods: this.admission.periods,
    };
    let fresh: boolean;
    try {
      fresh = await this.store.settle(input);
    } catch (error) {
      // Nothing was charged: there is nothing to record (the reservation expires by itself).
      if (!charge || !this.ledgerFallback) throw error;
      await this.ledgerFallback(settleEvent(input, this.now()));
      this.outcome.billing = { ...this.outcome.billing, status: 'ledger_direct' };
      this.logger.warn(
        { err: error, requestId: this.ids.requestId, teamId: this.ids.teamId },
        'budget store unavailable at settle: charge written straight to the ledger',
      );
      return;
    }
    const status = !fresh ? 'already_settled' : charge ? 'settled' : 'released';
    this.outcome.billing = { ...this.outcome.billing, status };
  }

  /** Provider usage when there is any; else an o200k estimate of what was sent and streamed. */
  private async charge(served: NonNullable<BillingSession['servedWith']>): Promise<Charge> {
    const usage = this.outcome.usage;
    let tokens = usage ? tokensFromUsage(usage) : undefined;
    const estimated = tokens === undefined;
    tokens ??= await estimateTokens(served.request, this.completionText?.() ?? '');
    const cost = costOf(served.version.price, tokens);
    return {
      tokens,
      microInr: toMicroInr(cost.inrUnits),
      ledger: {
        provider: served.spec.provider,
        model: served.spec.id,
        pricingId: served.version.id,
        usdInrRate: served.version.price.usdInrRate,
        promptTokens: tokens.promptTokens,
        cachedTokens: tokens.cachedPromptTokens,
        completionTokens: tokens.completionTokens,
        reasoningTokens: estimated ? 0 : reasoningTokensOf(usage!, tokens.completionTokens),
        costUsd: cost.usd,
        costInr: cost.inr,
        estimated,
      },
    };
  }
}

/** A subset of the completion (§7.3): reported for the record, never billed twice. */
function reasoningTokensOf(usage: Usage, completionTokens: number): number {
  const n = usage.completion_tokens_details?.reasoning_tokens ?? 0;
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, completionTokens) : 0;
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
