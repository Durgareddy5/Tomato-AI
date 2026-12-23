/** Budget entity: one row of `platform.budgets` (infra/migrations/003_access_policy_budgets.sql). */
export type BudgetPeriod = 'daily' | 'monthly';

export interface Budget {
  id: string;
  teamId: string;
  period: BudgetPeriod;
  /** numeric comes back as a string: money is never a float (§7.3). */
  limitInr: string | null;
  limitTokens: string | null;
  warnPct: number;
}

/** Spent in the current IST period, from the ledger. Decimal and integer strings: exact. */
export interface BudgetUsage {
  dailyInr: string;
  dailyTokens: string;
  monthlyInr: string;
  monthlyTokens: string;
}
