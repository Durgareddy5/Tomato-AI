import { MICRO_INR_SCALE, parseDecimal, rescale } from '@tomato/core';
import type { BudgetHeadroom } from './affordability';

/**
 * A team's budget limits (platform.budgets, one row per period) and what is
 * left of them (§7.2).
 */

export type BudgetPeriodName = 'daily' | 'monthly';
export const BUDGET_PERIODS: readonly BudgetPeriodName[] = ['daily', 'monthly'];

export interface PeriodLimit {
  /** null = no ₹ limit in this period. */
  limitMicroInr: bigint | null;
  /** null = no token limit in this period. */
  limitTokens: number | null;
  /** Warn when this percentage of a limit is used. */
  warnPct: number;
}

/** null = the team has no budget for that period. */
export type TeamBudgets = Readonly<Record<BudgetPeriodName, PeriodLimit | null>>;

export const NO_BUDGETS: TeamBudgets = { daily: null, monthly: null };

/** Whether any ₹ or token limit applies (without one there is nothing to reserve against). */
export const hasLimits = (budgets: TeamBudgets): boolean =>
  BUDGET_PERIODS.some((p) => {
    const limit = budgets[p];
    return limit !== null && (limit.limitMicroInr !== null || limit.limitTokens !== null);
  });

/** From the database's text forms: limit_inr numeric(14,4), limit_tokens bigint. */
export function periodLimitFromRow(
  limitInr: string | null,
  limitTokens: string | null,
  warnPct: number,
): PeriodLimit {
  let tokens: number | null = null;
  if (limitTokens !== null) {
    tokens = Number(limitTokens);
    if (!Number.isSafeInteger(tokens)) throw new Error(`token limit out of range: ${limitTokens}`);
  }
  return {
    // 4 decimals -> 6: a multiplication, never a rounding.
    limitMicroInr:
      limitInr === null ? null : rescale(parseDecimal(limitInr, 4), 4, MICRO_INR_SCALE, 'down'),
    limitTokens: tokens,
    warnPct,
  };
}

/** Counters as read from Redis. */
export interface PeriodUsage {
  spentMicroInr: bigint;
  spentTokens: number;
}

export interface BudgetUsage {
  daily: PeriodUsage;
  monthly: PeriodUsage;
  /** Reservations of requests still in flight. They count against every period. */
  held: { microInr: bigint; tokens: number };
}

/**
 * What can still be reserved: for each of ₹ and tokens, the smallest
 * (limit - spent - held) over the periods that limit it; null if none does.
 * Can be negative: a settled charge may exceed its reservation slightly
 * (e.g. a provider that ignores the cap).
 */
export function headroomOf(budgets: TeamBudgets, usage: BudgetUsage): BudgetHeadroom {
  let microInr: bigint | null = null;
  let tokens: number | null = null;
  for (const period of BUDGET_PERIODS) {
    const limit = budgets[period];
    if (!limit) continue;
    const spent = usage[period];
    if (limit.limitMicroInr !== null) {
      const left = limit.limitMicroInr - spent.spentMicroInr - usage.held.microInr;
      if (microInr === null || left < microInr) microInr = left;
    }
    if (limit.limitTokens !== null) {
      const left = limit.limitTokens - spent.spentTokens - usage.held.tokens;
      if (tokens === null || left < tokens) tokens = left;
    }
  }
  return { microInr, tokens };
}
