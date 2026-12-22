import { newId } from '@tomato/core';
import type { Queryable } from '@tomato/db';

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

  async listByTeam(db: Queryable, teamId: string): Promise<Budget[]> {
    const { rows } = await db.query<Budget>(
      `SELECT ${COLUMNS} FROM platform.budgets WHERE team_id = $1 ORDER BY period`,
      [teamId],
    );
    return rows;
  },
};
