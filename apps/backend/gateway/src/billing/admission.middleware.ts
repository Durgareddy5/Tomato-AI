import { Errors } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { NextFunction, Request, Response } from 'express';
import { BillingSession } from './billing-session';
import { budgetHeaders, rateLimitHeaders } from './budget-headers';
import { headroomOf } from './budget-limits';
import type { BudgetStore } from './budget-store';
import { budgetPeriods } from './periods';

/**
 * Per-key RPM and budget read, after authentication (§7.1, §7.2).
 *
 * One store call (one Redis round trip): the RPM window, the release of
 * expired reservations, and the team's counters. Headers are set here, so
 * they are on every response that follows, errors (429s) included.
 * Over the RPM limit -> 429 rate_limit_exceeded with Retry-After.
 * The budget is NOT judged here: the chat service decides which models
 * the team can afford (§7.2), and returns 429 budget_exceeded if none.
 */
export function admission(store: BudgetStore, logger: Logger, now: () => number = Date.now) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before admission');
    const ctx = req.ctx;
    const t = performance.now();
    const admittedAtMs = now();
    const periods = budgetPeriods(admittedAtMs);
    const result = await store.admit({
      keyId: auth.keyId,
      rpm: auth.rpm,
      teamId: auth.teamId,
      requestId: ctx.requestId,
      periods,
    });
    ctx.timings.admit = performance.now() - t;
    res.set(rateLimitHeaders(result.rateLimit));
    if (!result.allowed) {
      throw Errors.rateLimited(
        `Rate limit exceeded for this API key: ${auth.rpm} requests per minute.`,
        result.rateLimit.resetMs / 1000,
      );
    }
    if (result.expired.length > 0) {
      logger.warn(
        { teamId: auth.teamId, requestIds: result.expired },
        'released expired budget reservations (requests that never settled)',
      );
    }
    const headroom = headroomOf(auth.budgets, result.usage);
    res.set(budgetHeaders(auth.budgets, result.usage, headroom));
    ctx.billing = new BillingSession(
      { teamId: auth.teamId, keyId: auth.keyId, requestId: ctx.requestId },
      {
        admittedAtMs,
        periods,
        budgets: auth.budgets,
        usage: result.usage,
        headroom,
        rateLimit: result.rateLimit,
      },
      store,
      ctx.outcome,
      logger,
      now,
    );
    next();
  };
}
