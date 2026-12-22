import {
  budgetKeys,
  budgetPeriods,
  PERIOD_COUNTER_GRACE_MS,
  type PeriodWindow,
} from '@tomato/core';
import { LuaScript, type Queryable, type Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import { randomUUID } from 'node:crypto';

export const RECONCILE_LOCK = 'lock:reconcile';
/** Redis above the ledger this many runs in a row is not "in flight": warn. */
export const EXCESS_WARN_AFTER_RUNS = 3;

/**
 * Raises one period counter to the ledger's figures, never lowers it.
 * KEYS: the period's counter hash. ARGV: ledger micro-INR, ledger tokens, expireAt.
 * Returns {micro_inr before, tokens before, micro-INR added, tokens added}.
 * Field names are those of the gateway's budget scripts (budget-store.ts).
 */
const RAISE_LUA = `
local function int(n) return string.format('%d', n) end
local curInr = tonumber(redis.call('HGET', KEYS[1], 'micro_inr') or '0')
local curTok = tonumber(redis.call('HGET', KEYS[1], 'tokens') or '0')
local addInr = math.max(0, tonumber(ARGV[1]) - curInr)
local addTok = math.max(0, tonumber(ARGV[2]) - curTok)
if addInr > 0 then redis.call('HINCRBY', KEYS[1], 'micro_inr', int(addInr)) end
if addTok > 0 then redis.call('HINCRBY', KEYS[1], 'tokens', int(addTok)) end
if addInr > 0 or addTok > 0 then redis.call('PEXPIREAT', KEYS[1], ARGV[3]) end
return {int(curInr), int(curTok), int(addInr), int(addTok)}
`;
const raiseScript = new LuaScript(RAISE_LUA);

/** Releases the lock only if it is still ours (it may have expired and been taken). */
const UNLOCK_LUA = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) end
return 0
`;
const unlockScript = new LuaScript(UNLOCK_LUA);

export interface PeriodDrift {
  teamId: string;
  period: 'daily' | 'monthly';
  ledgerMicroInr: bigint;
  ledgerTokens: number;
  redisMicroInr: bigint;
  redisTokens: number;
  /** What was added to Redis (it was below the ledger). */
  raisedMicroInr: bigint;
  raisedTokens: number;
}

export type ReconcileResult =
  | { skipped: 'locked' }
  | {
      teams: number;
      /** Counters raised to the ledger (Redis lost data, or a charge went straight to Postgres). */
      raised: PeriodDrift[];
      /** Redis above the ledger: in flight to Postgres, or an entry that never got there. */
      excess: PeriodDrift[];
    };

export interface ReconcilerOptions {
  redis: Redis;
  db: Queryable;
  logger: Logger;
  now?: () => number;
  lockTtlMs?: number;
  /** Tests only: reconcile just these teams (the database may hold other teams' rows). */
  onlyTeams?: string[];
}

/**
 * Budget reconciliation (§7.2): every minute, under `lock:reconcile`, brings
 * each team's Redis counters for the current IST day and month up to the
 * Postgres ledger, the money truth.
 *
 * Why it only RAISES (decided 2026-12-22): every charge reaches Redis
 * before the ledger (the settle script updates the counter and writes the
 * stream event together; the worker writes Postgres afterwards). The ledger
 * is read FIRST, then each counter is compared inside one Lua call, so any
 * charge in the ledger snapshot is already in the counter, unless the counter
 * lost it (Redis restarted empty) or never had it (written straight to
 * Postgres while Redis was down). Raising to max(counter, ledger) adds exactly
 * those, and can never count a charge twice. Redis ABOVE the ledger is
 * normally charges still on their way to Postgres; lowering it could let a
 * team overspend, so it is only reported, and logged as a warning once it
 * persists for EXCESS_WARN_AFTER_RUNS runs (e.g. an event in the dead letters).
 *
 * Redis counters hold each charge rounded UP to a micro-rupee, so the ledger
 * side is summed the same way: sum(ceil(cost_inr * 10^6)). Equal means exact.
 *
 * Only teams with a charge in the ledger this month are visited: a team whose
 * only charges are missing from the ledger shows up in the dead letters
 * (`usage:dead`), which are watched separately.
 */
export class Reconciler {
  private readonly now: () => number;
  private readonly lockTtlMs: number;
  /** "team:period" -> consecutive runs with Redis above the ledger. */
  private readonly excessRuns = new Map<string, number>();

  constructor(private readonly o: ReconcilerOptions) {
    this.now = o.now ?? Date.now;
    this.lockTtlMs = o.lockTtlMs ?? 55_000;
  }

  async runOnce(): Promise<ReconcileResult> {
    const token = randomUUID();
    const locked = await this.o.redis.set(RECONCILE_LOCK, token, 'PX', this.lockTtlMs, 'NX');
    if (locked !== 'OK') return { skipped: 'locked' };
    try {
      return await this.reconcile();
    } finally {
      await unlockScript.run(this.o.redis, [RECONCILE_LOCK], [token]);
    }
  }

  /** Every `everyMs` until `signal` aborts. A failed run is logged; the next one retries. */
  async run(signal: AbortSignal, everyMs: number): Promise<void> {
    while (!signal.aborted) {
      try {
        const result = await this.runOnce();
        if (!('skipped' in result)) {
          this.o.logger.info(
            { teams: result.teams, raised: result.raised.length, excess: result.excess.length },
            'budget counters reconciled',
          );
        }
      } catch (error) {
        this.o.logger.error({ err: error }, 'reconciliation failed; retrying next interval');
      }
      await sleep(everyMs, signal);
    }
  }

  private async reconcile() {
    const periods = budgetPeriods(this.now());
    // 1. The ledger first (see the class comment: this order is what makes raising safe).
    const rows = await this.ledgerTotals(periods.daily, periods.monthly);

    const raised: PeriodDrift[] = [];
    const excess: PeriodDrift[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      const keys = budgetKeys(row.team_id, periods);
      for (const period of ['daily', 'monthly'] as const) {
        const ledgerMicroInr = BigInt(row[`${period}_micro_inr`]);
        const ledgerTokens = Number(row[`${period}_tokens`]);
        // 2. Then each counter, compared and raised atomically.
        const [inrBefore, tokBefore, addInr, addTok] = (await raiseScript.run(
          this.o.redis,
          [keys[period]],
          [
            ledgerMicroInr.toString(),
            ledgerTokens,
            periods[period].endsAtMs + PERIOD_COUNTER_GRACE_MS,
          ],
        )) as [string, string, string, string];
        const drift: PeriodDrift = {
          teamId: row.team_id,
          period,
          ledgerMicroInr,
          ledgerTokens,
          redisMicroInr: BigInt(inrBefore),
          redisTokens: Number(tokBefore),
          raisedMicroInr: BigInt(addInr),
          raisedTokens: Number(addTok),
        };
        if (drift.raisedMicroInr > 0n || drift.raisedTokens > 0) {
          raised.push(drift);
          this.o.logger.warn(
            { ...loggable(drift) },
            'budget counter was below the ledger: raised to it',
          );
        }
        const key = `${row.team_id}:${period}`;
        if (drift.redisMicroInr > ledgerMicroInr || drift.redisTokens > ledgerTokens) {
          excess.push(drift);
          seen.add(key);
          const runs = (this.excessRuns.get(key) ?? 0) + 1;
          this.excessRuns.set(key, runs);
          if (runs === EXCESS_WARN_AFTER_RUNS) {
            this.o.logger.warn(
              { ...loggable(drift), runs },
              'budget counter above the ledger for several runs: a charge may be missing from the ledger (check the usage dead letters)',
            );
          }
        }
      }
    }
    for (const key of this.excessRuns.keys()) if (!seen.has(key)) this.excessRuns.delete(key);
    return { teams: rows.length, raised, excess };
  }

  /** Per team: the current IST day's and month's charges, summed as Redis sums them. */
  private async ledgerTotals(day: PeriodWindow, month: PeriodWindow) {
    const { rows } = await this.o.db.query<{
      team_id: string;
      daily_micro_inr: string;
      daily_tokens: string;
      monthly_micro_inr: string;
      monthly_tokens: string;
    }>(
      `SELECT team_id,
              coalesce(sum(ceil(cost_inr * 1000000)) FILTER (WHERE created_at >= $3 AND created_at < $5), 0)::text
                AS daily_micro_inr,
              coalesce(sum(prompt_tokens + completion_tokens) FILTER (WHERE created_at >= $3 AND created_at < $5), 0)::text
                AS daily_tokens,
              sum(ceil(cost_inr * 1000000))::text AS monthly_micro_inr,
              sum(prompt_tokens + completion_tokens)::text AS monthly_tokens
         FROM platform.usage_ledger
        WHERE kind = 'charge'                 -- what the gateway counts in Redis
          AND team_id IS NOT NULL
          AND created_at >= $1 AND created_at < $2
          AND ($4::uuid[] IS NULL OR team_id = ANY($4))
        GROUP BY team_id`,
      [
        new Date(month.startsAtMs),
        new Date(month.endsAtMs),
        new Date(day.startsAtMs),
        this.o.onlyTeams ?? null,
        new Date(day.endsAtMs),
      ],
    );
    return rows;
  }
}

/** bigint is not JSON: log amounts as strings. */
const loggable = (d: PeriodDrift) => ({
  ...d,
  ledgerMicroInr: d.ledgerMicroInr.toString(),
  redisMicroInr: d.redisMicroInr.toString(),
  raisedMicroInr: d.raisedMicroInr.toString(),
});

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
