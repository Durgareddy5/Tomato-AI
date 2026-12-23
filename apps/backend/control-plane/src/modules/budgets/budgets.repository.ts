import { newId } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import type { Budget, BudgetPeriod, BudgetUsage } from './budgets.model';

const COLUMNS = `id, team_id AS "teamId", period, limit_inr AS "limitInr",
  limit_tokens AS "limitTokens", warn_pct AS "warnPct"`;

export const budgetsRepository = {
  /** One budget per (team, period): setting it again replaces the limit. */
  async upsert(
    db: Queryable,
    budget: { teamId: string; period: BudgetPeriod; limitInr: string | null },
  ): Promise<Budget> {
    const { rows } = await db.query<Budget>(
      `INSERT INTO platform.budgets (id, team_id, period, limit_inr)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (team_id, period) DO UPDATE SET limit_inr = EXCLUDED.limit_inr
       RETURNING ${COLUMNS}`,
      [newId(), budget.teamId, budget.period, budget.limitInr],
    );
    return rows[0]!;
  },

  /** Sets every field of the period's budget (the admin console's form). */
  async set(
    db: Queryable,
    b: {
      teamId: string;
      period: BudgetPeriod;
      limitInr: string | null;
      limitTokens: string | null;
      warnPct: number;
    },
  ): Promise<Budget> {
    const { rows } = await db.query<Budget>(
      `INSERT INTO platform.budgets (id, team_id, period, limit_inr, limit_tokens, warn_pct)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (team_id, period) DO UPDATE
         SET limit_inr = EXCLUDED.limit_inr,
             limit_tokens = EXCLUDED.limit_tokens,
             warn_pct = EXCLUDED.warn_pct
       RETURNING ${COLUMNS}`,
      [newId(), b.teamId, b.period, b.limitInr, b.limitTokens, b.warnPct],
    );
    return rows[0]!;
  },

  /** Locks the period's row, if any, for a change in the same transaction. */
  async findForUpdate(
    db: Queryable,
    teamId: string,
    period: BudgetPeriod,
  ): Promise<Budget | undefined> {
    const { rows } = await db.query<Budget>(
      `SELECT ${COLUMNS} FROM platform.budgets WHERE team_id = $1 AND period = $2 FOR UPDATE`,
      [teamId, period],
    );
    return rows[0];
  },

  async remove(db: Queryable, teamId: string, period: BudgetPeriod): Promise<boolean> {
    const { rowCount } = await db.query(
      `DELETE FROM platform.budgets WHERE team_id = $1 AND period = $2`,
      [teamId, period],
    );
    return (rowCount ?? 0) > 0;
  },

  /**
   * Spent in the current IST day and month, from the ledger (the true figure
   * Redis counters are reconciled against, §7.2; it can lag a few seconds).
   * Same periods and token count as platform.v_budget_usage (migration 005),
   * but bounded by the team's index instead of grouping the whole ledger.
   */
  async usage(db: Queryable, teamId: string, now: Date): Promise<BudgetUsage> {
    const { rows } = await db.query<BudgetUsage>(
      `WITH b AS (
         SELECT date_trunc('day', $2::timestamptz AT TIME ZONE 'Asia/Kolkata')
                  AT TIME ZONE 'Asia/Kolkata' AS day_start,
                date_trunc('month', $2::timestamptz AT TIME ZONE 'Asia/Kolkata')
                  AT TIME ZONE 'Asia/Kolkata' AS month_start
       )
       SELECT COALESCE(sum(l.cost_inr) FILTER (WHERE l.created_at >= b.day_start), 0)::text
                AS "dailyInr",
              COALESCE(sum(l.prompt_tokens + l.completion_tokens)
                FILTER (WHERE l.created_at >= b.day_start), 0)::text AS "dailyTokens",
              COALESCE(sum(l.cost_inr), 0)::text AS "monthlyInr",
              COALESCE(sum(l.prompt_tokens + l.completion_tokens), 0)::text AS "monthlyTokens"
         FROM b
         LEFT JOIN platform.usage_ledger l
           ON l.team_id = $1 AND l.created_at >= b.month_start AND l.created_at <= $2
        GROUP BY b.day_start, b.month_start`,
      [teamId, now],
    );
    return rows[0]!;
  },

  async listByTeam(db: Queryable, teamId: string): Promise<Budget[]> {
    const { rows } = await db.query<Budget>(
      `SELECT ${COLUMNS} FROM platform.budgets WHERE team_id = $1 ORDER BY period`,
      [teamId],
    );
    return rows;
  },
};
