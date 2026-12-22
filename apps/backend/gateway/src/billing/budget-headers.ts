import { formatDecimal, MICRO_INR_SCALE } from '@tomato/core';
import type { BudgetHeadroom } from './affordability';
import { BUDGET_PERIODS, type BudgetUsage, type TeamBudgets } from './budget-limits';
import type { RateLimitState } from './budget-store';

/**
 * Response headers for limits and budgets (§7.1, §7.2). All describe the
 * state at admission, i.e. before this request's own cost.
 */

/**
 * X-RateLimit-Limit: the key's requests per minute.
 * X-RateLimit-Remaining: requests left in the current 60 s window.
 * X-RateLimit-Reset: seconds until the oldest request leaves the window
 * (a slot frees up), rounded up.
 */
export function rateLimitHeaders(state: RateLimitState): Record<string, string> {
  return {
    'x-ratelimit-limit': String(state.limit),
    'x-ratelimit-remaining': String(state.remaining),
    'x-ratelimit-reset': String(Math.ceil(state.resetMs / 1000)),
  };
}

/**
 * X-Tomato-Budget-Remaining-INR / -Tokens: what is left in the tightest
 * period (never below 0), present only when such a limit exists.
 * X-Tomato-Budget-Warning: each limit at or above its warn_pct, e.g.
 * "monthly_inr=85%" (comma-separated), counting spend plus requests in flight.
 */
export function budgetHeaders(
  budgets: TeamBudgets,
  usage: BudgetUsage,
  headroom: BudgetHeadroom,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (headroom.microInr !== null) {
    const left = headroom.microInr > 0n ? headroom.microInr : 0n;
    headers['x-tomato-budget-remaining-inr'] = formatDecimal(left, MICRO_INR_SCALE);
  }
  if (headroom.tokens !== null) {
    headers['x-tomato-budget-remaining-tokens'] = String(Math.max(0, headroom.tokens));
  }

  const warnings: string[] = [];
  for (const period of BUDGET_PERIODS) {
    const limit = budgets[period];
    if (!limit) continue;
    const spent = usage[period];
    if (limit.limitMicroInr !== null) {
      const used = spent.spentMicroInr + usage.held.microInr;
      const pct = limit.limitMicroInr === 0n ? 100 : Number((used * 100n) / limit.limitMicroInr);
      if (pct >= limit.warnPct) warnings.push(`${period}_inr=${pct}%`);
    }
    if (limit.limitTokens !== null) {
      const used = spent.spentTokens + usage.held.tokens;
      const pct = limit.limitTokens === 0 ? 100 : Math.floor((used * 100) / limit.limitTokens);
      if (pct >= limit.warnPct) warnings.push(`${period}_tokens=${pct}%`);
    }
  }
  if (warnings.length > 0) headers['x-tomato-budget-warning'] = warnings.join(', ');
  return headers;
}
