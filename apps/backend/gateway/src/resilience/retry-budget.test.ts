import { describe, expect, it } from 'vitest';
import { RetryBudget } from './retry-budget';

describe('RetryBudget (5 + 20% per 60 s, per provider)', () => {
  it('low traffic: the floor allows up to 5 retries', () => {
    const budget = new RetryBudget(() => 0);
    budget.recordRequest('gemini');
    const allowed = Array.from({ length: 7 }, () => budget.tryRetry('gemini'));
    expect(allowed).toEqual([true, true, true, true, true, false, false]);
  });

  it('high traffic: about 20% of requests on top of the floor', () => {
    const budget = new RetryBudget(() => 0);
    for (let i = 0; i < 100; i++) budget.recordRequest('groq');
    let granted = 0;
    while (budget.tryRetry('groq')) granted++;
    expect(granted).toBe(25); // 5 + 20% of 100
  });

  it('providers have separate budgets', () => {
    const budget = new RetryBudget(() => 0);
    for (let i = 0; i < 5; i++) budget.tryRetry('groq');
    expect(budget.tryRetry('groq')).toBe(false);
    expect(budget.tryRetry('gemini')).toBe(true);
  });

  it('old requests and retries leave the 60 s window', () => {
    let now = 0;
    const budget = new RetryBudget(() => now);
    for (let i = 0; i < 5; i++) budget.tryRetry('groq');
    expect(budget.tryRetry('groq')).toBe(false);
    now = 60_000; // the bucket of second 0 is now outside (60, 0] -> dropped
    expect(budget.tryRetry('groq')).toBe(true);
  });
});
