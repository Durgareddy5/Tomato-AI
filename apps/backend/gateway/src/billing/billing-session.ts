import type { ModelSpec } from '@tomato/providers';
import type { AffordableAttempt, BudgetHeadroom } from './affordability';
import { BUDGET_PERIODS, type BudgetUsage, type TeamBudgets } from './budget-limits';
import type { BudgetStore, RateLimitState } from './budget-store';
import type { BudgetPeriods } from './periods';

/**
 * A reservation outlives its upstream call by this much before it is
 * presumed dead (gateway crash) and released by the next admit (§7.2).
 */
export const RESERVATION_GRACE_MS = 5 * 60_000;

export interface Admission {
  admittedAtMs: number;
  /** The IST periods the request is charged to, fixed at admission. */
  periods: BudgetPeriods;
  budgets: TeamBudgets;
  usage: BudgetUsage;
  headroom: BudgetHeadroom;
  rateLimit: RateLimitState;
}

/**
 * One request's budget state (§7.2): created by the admission middleware,
 * used by the chat service to reserve per attempt, and (Phase 4b) settled
 * once when the request is over.
 */
export class BillingSession {
  /** What is reserved in the store for this request right now. */
  private reservedFor: AffordableAttempt | undefined;

  constructor(
    readonly ids: { teamId: string; keyId: string; requestId: string },
    readonly admission: Admission,
    private readonly store: BudgetStore,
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
    }
    this.reservedFor = attempt;
    return true;
  }

  /** The reservation in force (undefined until the first successful reserve). */
  get reserved(): AffordableAttempt | undefined {
    return this.reservedFor;
  }
}
