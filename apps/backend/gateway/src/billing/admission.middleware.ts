import { budgetPeriods, Errors } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { NextFunction, Request, Response } from 'express';
import { BillingSession, type LedgerFallback } from './billing-session';
import { budgetHeaders, rateLimitHeaders } from './budget-headers';
import { hasLimits, headroomOf, type BudgetUsage } from './budget-limits';
import type { AdmitResult, BudgetStore } from './budget-store';
import type { LocalRateLimiter } from './local-rate-limiter';

/** While the store is down, warn at most this often (every request would flood the log). */
const WARN_EVERY_MS = 10_000;

const NOTHING_USED: BudgetUsage = {
  held: { microInr: 0n, tokens: 0 },
  daily: { spentMicroInr: 0n, spentTokens: 0 },
  monthly: { spentMicroInr: 0n, spentTokens: 0 },
};

export interface AdmissionDeps {
  store: BudgetStore;
  /** Per-key RPM inside this process, used only while the store is down. */
  local: LocalRateLimiter;
  logger: Logger;
  now?: () => number;
  /** Where a charge goes when the store is down at settle (the Postgres ledger). */
  ledgerFallback?: LedgerFallback;
}

/**
 * Per-key RPM and budget read, after authentication (§7.1, §7.2).
 *
 * One store call (one Redis round trip): the RPM window, the release of
 * expired reservations, and the team's counters. Headers are set here, so
 * they are on every response that follows, errors (429s) included.
 * Over the RPM limit -> 429 rate_limit_exceeded with Retry-After.
 * The budget is NOT judged here: the chat service decides which models
 * the team can afford (§7.2), and returns 429 budget_exceeded if none.
 *
 * If the store cannot be reached (Redis down):
 * - RPM falls back to this process's share of the key's limit;
 * - a team with a ₹ or token budget is refused with 503 budget_unavailable
 *   (fail closed: one replica cannot know what the others have spent);
 * - a team without limits is served; its settle fails and is logged.
 */
export function admission({ store, local, logger, now = Date.now, ledgerFallback }: AdmissionDeps) {
  let lastWarnMs = -Infinity;

  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const auth = req.auth;
    if (!auth) throw new Error('requireApiKey must run before admission');
    const ctx = req.ctx;
    const t = performance.now();
    const admittedAtMs = now();
    const periods = budgetPeriods(admittedAtMs);

    let result: AdmitResult;
    let storeDown = false;
    try {
      result = await store.admit({
        keyId: auth.keyId,
        rpm: auth.rpm,
        teamId: auth.teamId,
        requestId: ctx.requestId,
        periods,
      });
    } catch (error) {
      storeDown = true;
      if (admittedAtMs - lastWarnMs >= WARN_EVERY_MS) {
        lastWarnMs = admittedAtMs;
        logger.warn(
          { err: error },
          'budget store unavailable: per-process RPM; teams with a budget get 503 until it is back',
        );
      }
      const hit = local.hit(auth.keyId, auth.rpm);
      result = hit.allowed
        ? { allowed: true, rateLimit: hit.rateLimit, usage: NOTHING_USED, expired: [] }
        : { allowed: false, rateLimit: hit.rateLimit };
    }
    ctx.timings.admit = performance.now() - t;
    res.set(rateLimitHeaders(result.rateLimit));
    if (!result.allowed) {
      throw Errors.rateLimited(
        `Rate limit exceeded for this API key: ${result.rateLimit.limit} requests per minute.`,
        result.rateLimit.resetMs / 1000,
      );
    }
    if (storeDown && hasLimits(auth.budgets)) throw Errors.budgetUnavailable();
    if (result.expired.length > 0) {
      logger.warn(
        { teamId: auth.teamId, requestIds: result.expired },
        'released expired budget reservations (requests that never settled)',
      );
    }
    const headroom = headroomOf(auth.budgets, result.usage);
    // Budget headers only from real counters (while down, only teams without limits get here).
    if (!storeDown) res.set(budgetHeaders(auth.budgets, result.usage, headroom));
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
      ledgerFallback,
    );
    next();
  };
}
