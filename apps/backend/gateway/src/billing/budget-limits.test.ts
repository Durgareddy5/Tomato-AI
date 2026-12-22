import { describe, expect, it } from 'vitest';
import {
  headroomOf,
  NO_BUDGETS,
  periodLimitFromRow,
  type BudgetUsage,
  type TeamBudgets,
} from './budget-limits';

const usage = (over: Partial<BudgetUsage> = {}): BudgetUsage => ({
  daily: { spentMicroInr: 0n, spentTokens: 0 },
  monthly: { spentMicroInr: 0n, spentTokens: 0 },
  held: { microInr: 0n, tokens: 0 },
  ...over,
});

describe('periodLimitFromRow', () => {
  it('converts numeric(14,4) rupees to micro-rupees exactly', () => {
    expect(periodLimitFromRow('0.1000', null, 80)).toEqual({
      limitMicroInr: 100_000n,
      limitTokens: null,
      warnPct: 80,
    });
    expect(periodLimitFromRow('1000000000.0000', '5000', 90)).toEqual({
      limitMicroInr: 1_000_000_000_000_000n,
      limitTokens: 5000,
      warnPct: 90,
    });
    expect(periodLimitFromRow('0.0001', null, 80).limitMicroInr).toBe(100n);
  });

  it('refuses a token limit it cannot hold exactly', () => {
    expect(() => periodLimitFromRow(null, '9007199254740993', 80)).toThrow(/out of range/);
  });
});

describe('headroomOf', () => {
  it('is unlimited (null) without budgets', () => {
    expect(headroomOf(NO_BUDGETS, usage())).toEqual({ microInr: null, tokens: null });
  });

  it('subtracts spend and in-flight reservations', () => {
    const budgets: TeamBudgets = {
      daily: null,
      monthly: { limitMicroInr: 1_000_000n, limitTokens: null, warnPct: 80 },
    };
    const u = usage({
      monthly: { spentMicroInr: 300_000n, spentTokens: 999 },
      held: { microInr: 50_000n, tokens: 10 },
    });
    expect(headroomOf(budgets, u)).toEqual({ microInr: 650_000n, tokens: null });
  });

  it('takes the tightest period, per dimension', () => {
    const budgets: TeamBudgets = {
      daily: { limitMicroInr: 100_000n, limitTokens: 100_000, warnPct: 80 },
      monthly: { limitMicroInr: 1_000_000n, limitTokens: 10_000, warnPct: 80 },
    };
    const u = usage({
      daily: { spentMicroInr: 40_000n, spentTokens: 2_000 },
      monthly: { spentMicroInr: 900_000n, spentTokens: 9_000 },
      held: { microInr: 1_000n, tokens: 500 },
    });
    // ₹: daily 100k-40k-1k = 59k, monthly 1M-900k-1k = 99k -> 59k
    // tokens: daily 100k-2k-500 = 97.5k, monthly 10k-9k-500 = 500 -> 500
    expect(headroomOf(budgets, u)).toEqual({ microInr: 59_000n, tokens: 500 });
  });

  it('goes negative when spend overran the limit', () => {
    const budgets: TeamBudgets = {
      daily: { limitMicroInr: 100n, limitTokens: null, warnPct: 80 },
      monthly: null,
    };
    expect(headroomOf(budgets, usage({ daily: { spentMicroInr: 130n, spentTokens: 0 } }))).toEqual({
      microInr: -30n,
      tokens: null,
    });
  });
});
