import type { BudgetPeriods } from './periods';

/**
 * Redis keys of a team's budget state (§13.7). One definition for every
 * service: the gateway's scripts write them, the trace-worker's
 * reconciliation reads and corrects them.
 * - held      hash micro_inr, tokens: reservations in flight
 * - resv      hash requestId -> "microInr:tokens", one per request
 * - resvExp   sorted set requestId -> expiry (ms)
 * - daily     hash micro_inr, tokens: spent in the IST day
 * - monthly   hash micro_inr, tokens: spent in the IST month
 */
export const budgetKeys = (teamId: string, periods: BudgetPeriods) => ({
  held: `budget:${teamId}:held`,
  resv: `budget:${teamId}:resv`,
  resvExp: `budget:${teamId}:resv:exp`,
  daily: `budget:${teamId}:d:${periods.daily.id}`,
  monthly: `budget:${teamId}:m:${periods.monthly.id}`,
});
