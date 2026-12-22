import { describe, expect, it } from 'vitest';
import { headroomOf, NO_BUDGETS, type BudgetUsage, type TeamBudgets } from './budget-limits';
import { budgetHeaders, rateLimitHeaders } from './budget-headers';

const usage = (over: Partial<BudgetUsage> = {}): BudgetUsage => ({
  daily: { spentMicroInr: 0n, spentTokens: 0 },
  monthly: { spentMicroInr: 0n, spentTokens: 0 },
  held: { microInr: 0n, tokens: 0 },
  ...over,
});
const headersFor = (budgets: TeamBudgets, u: BudgetUsage) =>
  budgetHeaders(budgets, u, headroomOf(budgets, u));

describe('rateLimitHeaders', () => {
  it('reports the window, with the reset rounded up to whole seconds', () => {
    expect(rateLimitHeaders({ limit: 60, remaining: 59, resetMs: 59_001 })).toEqual({
      'x-ratelimit-limit': '60',
      'x-ratelimit-remaining': '59',
      'x-ratelimit-reset': '60',
    });
  });
});

describe('budgetHeaders', () => {
  it('sends nothing for a team without budgets', () => {
    expect(headersFor(NO_BUDGETS, usage())).toEqual({});
  });

  it('remaining ₹ with 6 decimals, tokens as an integer; no warning below warn_pct', () => {
    const budgets: TeamBudgets = {
      daily: null,
      monthly: { limitMicroInr: 1_000_000n, limitTokens: 50_000, warnPct: 80 },
    };
    const u = usage({
      monthly: { spentMicroInr: 400_000n, spentTokens: 10_000 },
      held: { microInr: 2_500n, tokens: 500 },
    });
    expect(headersFor(budgets, u)).toEqual({
      'x-tomato-budget-remaining-inr': '0.597500',
      'x-tomato-budget-remaining-tokens': '39500',
    });
  });

  it('warns per limit at or above warn_pct, counting requests in flight', () => {
    const budgets: TeamBudgets = {
      daily: { limitMicroInr: 100_000n, limitTokens: null, warnPct: 80 },
      monthly: { limitMicroInr: null, limitTokens: 1000, warnPct: 90 },
    };
    const u = usage({
      daily: { spentMicroInr: 70_000n, spentTokens: 0 },
      monthly: { spentMicroInr: 0n, spentTokens: 890 },
      held: { microInr: 10_000n, tokens: 5 },
    });
    // daily ₹: (70k + 10k) / 100k = 80% -> warn; monthly tokens: 895 / 1000 = 89% -> no
    expect(headersFor(budgets, u)['x-tomato-budget-warning']).toBe('daily_inr=80%');
  });

  it('an overspent budget shows 0 left, never a negative number', () => {
    const budgets: TeamBudgets = {
      daily: { limitMicroInr: 100n, limitTokens: null, warnPct: 80 },
      monthly: null,
    };
    expect(headersFor(budgets, usage({ daily: { spentMicroInr: 150n, spentTokens: 0 } }))).toEqual({
      'x-tomato-budget-remaining-inr': '0.000000',
      'x-tomato-budget-warning': 'daily_inr=150%',
    });
  });
});
