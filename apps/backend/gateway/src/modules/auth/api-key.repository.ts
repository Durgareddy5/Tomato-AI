import type { Pool } from 'pg';
import { periodLimitFromRow, type PeriodLimit } from '../../billing/budget-limits';
import type { ApiKeyRecord } from './auth.model';

export interface ApiKeyRepository {
  findByHash(keyHash: string): Promise<ApiKeyRecord | undefined>;
}

interface Row {
  keyId: string;
  keyPrefix: string;
  keyStatus: ApiKeyRecord['keyStatus'];
  teamId: string;
  teamName: string;
  teamStatus: ApiKeyRecord['teamStatus'];
  rpm: number;
  dailyLimitInr: string | null;
  dailyLimitTokens: string | null;
  dailyWarnPct: number | null;
  monthlyLimitInr: string | null;
  monthlyLimitTokens: string | null;
  monthlyWarnPct: number | null;
}

/** warnPct is NOT NULL in the table, so null here means "no budget row for this period". */
const limitOf = (
  limitInr: string | null,
  limitTokens: string | null,
  warnPct: number | null,
): PeriodLimit | null =>
  warnPct === null ? null : periodLimitFromRow(limitInr, limitTokens, warnPct);

/** Read-only: the gateway never writes configuration (§13.2). */
export class PgApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly pool: Pool) {}

  /**
   * The key, its team and the team's budgets in one query. platform.budgets
   * has at most one row per (team, period), so each LEFT JOIN adds at most
   * one row. Money and token limits come back as text: exact, never a float.
   */
  async findByHash(keyHash: string): Promise<ApiKeyRecord | undefined> {
    const { rows } = await this.pool.query<Row>(
      `SELECT k.id                 AS "keyId",
              k.prefix             AS "keyPrefix",
              k.status             AS "keyStatus",
              t.id                 AS "teamId",
              t.name               AS "teamName",
              t.status             AS "teamStatus",
              k.rpm                AS "rpm",
              d.limit_inr::text    AS "dailyLimitInr",
              d.limit_tokens::text AS "dailyLimitTokens",
              d.warn_pct           AS "dailyWarnPct",
              m.limit_inr::text    AS "monthlyLimitInr",
              m.limit_tokens::text AS "monthlyLimitTokens",
              m.warn_pct           AS "monthlyWarnPct"
         FROM platform.api_keys k
         JOIN platform.teams t ON t.id = k.team_id
         LEFT JOIN platform.budgets d ON d.team_id = t.id AND d.period = 'daily'
         LEFT JOIN platform.budgets m ON m.team_id = t.id AND m.period = 'monthly'
        WHERE k.key_hash = $1`,
      [keyHash],
    );
    const row = rows[0];
    if (!row) return undefined;
    return {
      keyId: row.keyId,
      keyPrefix: row.keyPrefix,
      keyStatus: row.keyStatus,
      teamId: row.teamId,
      teamName: row.teamName,
      teamStatus: row.teamStatus,
      rpm: row.rpm,
      budgets: {
        daily: limitOf(row.dailyLimitInr, row.dailyLimitTokens, row.dailyWarnPct),
        monthly: limitOf(row.monthlyLimitInr, row.monthlyLimitTokens, row.monthlyWarnPct),
      },
    };
  }
}
