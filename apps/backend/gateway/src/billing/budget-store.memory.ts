import type { UsageEvent } from '@tomato/core';
import type { BudgetPeriodName } from './budget-limits';
import {
  expireEvent,
  RATE_WINDOW_MS,
  reserveEvent,
  settleEvent,
  type AdmitInput,
  type AdmitResult,
  type BudgetStore,
  type ReserveInput,
  type SettleInput,
} from './budget-store';

/**
 * Per-process BudgetStore with exactly the rules of the Redis scripts
 * (budget-store.ts); budget-store.contract.ts runs the same tests on both.
 * For tests only: when Redis is down, budgeted teams fail closed (503
 * budget_unavailable) rather than trust one replica's view of the budget.
 */
export class InMemoryBudgetStore implements BudgetStore {
  /** The usage stream: every change, in order (unbounded: tests only). */
  readonly events: UsageEvent[] = [];
  private readonly windows = new Map<string, number[]>();
  /** Spent per period key, e.g. "team:d:2026-12-22". */
  private readonly spent = new Map<string, { microInr: bigint; tokens: number }>();
  private readonly held = new Map<string, { microInr: bigint; tokens: number }>();
  /** team -> requestId -> reservation */
  private readonly reservations = new Map<
    string,
    Map<string, { microInr: bigint; tokens: number; expiresAtMs: number }>
  >();
  private readonly settled = new Set<string>();

  constructor(private readonly now: () => number = Date.now) {}

  async admit(input: AdmitInput): Promise<AdmitResult> {
    const now = this.now();
    const window = (this.windows.get(input.keyId) ?? []).filter((t) => t > now - RATE_WINDOW_MS);
    this.windows.set(input.keyId, window);
    if (window.length >= input.rpm) {
      return {
        allowed: false,
        rateLimit: {
          limit: input.rpm,
          remaining: 0,
          resetMs: Math.max(0, window[0]! + RATE_WINDOW_MS - now),
        },
      };
    }
    window.push(now);

    const expired: string[] = [];
    const team = this.reservations.get(input.teamId);
    for (const [id, r] of team ?? []) {
      if (r.expiresAtMs <= now) {
        this.addHeld(input.teamId, -r.microInr, -r.tokens);
        team!.delete(id);
        expired.push(id);
        this.events.push(expireEvent(input.teamId, id, now));
      }
    }
    const held = this.held.get(input.teamId) ?? { microInr: 0n, tokens: 0 };
    const spentIn = (period: BudgetPeriodName) => {
      const s = this.spent.get(periodKey(input.teamId, input.periods, period));
      return { spentMicroInr: s?.microInr ?? 0n, spentTokens: s?.tokens ?? 0 };
    };
    return {
      allowed: true,
      rateLimit: {
        limit: input.rpm,
        remaining: Math.max(0, input.rpm - window.length),
        resetMs: Math.max(0, window[0]! + RATE_WINDOW_MS - now),
      },
      expired,
      usage: {
        held: { ...held },
        daily: spentIn('daily'),
        monthly: spentIn('monthly'),
      },
    };
  }

  async reserve(input: ReserveInput): Promise<boolean> {
    const team = this.reservations.get(input.teamId) ?? new Map();
    const old = team.get(input.requestId) ?? { microInr: 0n, tokens: 0 };
    const held = this.held.get(input.teamId) ?? { microInr: 0n, tokens: 0 };
    for (const period of ['daily', 'monthly'] as const) {
      const limit = input.budgets[period];
      if (!limit) continue;
      const spent = this.spent.get(periodKey(input.teamId, input.periods, period));
      if (
        limit.limitMicroInr !== null &&
        input.microInr > old.microInr &&
        (spent?.microInr ?? 0n) + held.microInr - old.microInr + input.microInr >
          limit.limitMicroInr
      ) {
        return false;
      }
      if (
        limit.limitTokens !== null &&
        input.tokens > old.tokens &&
        (spent?.tokens ?? 0) + held.tokens - old.tokens + input.tokens > limit.limitTokens
      ) {
        return false;
      }
    }
    this.addHeld(input.teamId, input.microInr - old.microInr, input.tokens - old.tokens);
    team.set(input.requestId, {
      microInr: input.microInr,
      tokens: input.tokens,
      expiresAtMs: input.expiresAtMs,
    });
    this.reservations.set(input.teamId, team);
    this.events.push(reserveEvent(input, this.now()));
    return true;
  }

  async settle(input: SettleInput): Promise<boolean> {
    if (this.settled.has(input.requestId)) return false;
    this.settled.add(input.requestId);
    const team = this.reservations.get(input.teamId);
    const r = team?.get(input.requestId);
    if (r) {
      this.addHeld(input.teamId, -r.microInr, -r.tokens);
      team!.delete(input.requestId);
    }
    for (const period of ['daily', 'monthly'] as const) {
      const key = periodKey(input.teamId, input.periods, period);
      const s = this.spent.get(key) ?? { microInr: 0n, tokens: 0 };
      this.spent.set(key, {
        microInr: s.microInr + input.microInr,
        tokens: s.tokens + input.tokens,
      });
    }
    this.events.push(settleEvent(input, this.now()));
    return true;
  }

  private addHeld(teamId: string, microInr: bigint, tokens: number) {
    const h = this.held.get(teamId) ?? { microInr: 0n, tokens: 0 };
    this.held.set(teamId, { microInr: h.microInr + microInr, tokens: h.tokens + tokens });
  }
}

const periodKey = (teamId: string, periods: AdmitInput['periods'], period: BudgetPeriodName) =>
  `${teamId}:${period}:${periods[period].id}`;
