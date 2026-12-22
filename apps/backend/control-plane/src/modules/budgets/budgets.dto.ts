import type { Budget, BudgetPeriod } from './budgets.model';

export interface BudgetDto {
  period: BudgetPeriod;
  /** Decimal string, e.g. "12.5000": exact, unlike a JSON number. */
  limit_inr: string | null;
  limit_tokens: string | null;
  warn_pct: number;
}

export const toBudgetDto = (b: Budget): BudgetDto => ({
  period: b.period,
  limit_inr: b.limitInr,
  limit_tokens: b.limitTokens,
  warn_pct: b.warnPct,
});
