import type { AttemptRecord } from '../resilience/failover';
import type { RoutePlan } from '../routing/router';

/**
 * The team's own budget cannot cover the request (§7.2): no candidate fits
 * what is left, either when planning (nothing affordable at all) or at
 * reservation time (others spent the money in between). Becomes 429
 * budget_exceeded, never confused with providers_rate_limited.
 */
export class BudgetExceededError extends Error {
  constructor(
    readonly attempts: AttemptRecord[],
    readonly skipped: RoutePlan['skipped'],
  ) {
    super('Team budget exceeded');
    this.name = 'BudgetExceededError';
  }
}
