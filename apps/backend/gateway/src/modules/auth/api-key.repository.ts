import {
  DEFAULT_GUARDRAILS,
  DEFAULT_TEAM_CACHE,
  type CacheRule,
  type GuardrailPolicy,
  type PiiMode,
  type TeamCachePolicy,
} from '@tomato/core';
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
  /** NULL when the team has no policy row (teams made before §13.3 ensured one). */
  piiMode: PiiMode | null;
  piiTtlSeconds: number | null;
  storePrompts: boolean | null;
  blockedTopics: string[];
  cacheEnabled: boolean | null;
  cacheThreshold: number | null;
  cacheTtlSeconds: number | null;
  /** team_policies.updated_at in microseconds since the epoch (text): the cache version. */
  policyVersion: string | null;
  cacheRules: CacheRule[];
}

/** Every column is NOT NULL, so one null means the whole row is missing. */
const guardrailsOf = (row: Row): GuardrailPolicy =>
  row.piiMode === null || row.piiTtlSeconds === null || row.storePrompts === null
    ? { ...DEFAULT_GUARDRAILS, blockedTopics: row.blockedTopics }
    : {
        piiMode: row.piiMode,
        piiTtlSeconds: row.piiTtlSeconds,
        storePrompts: row.storePrompts,
        blockedTopics: row.blockedTopics,
      };

/** Without a policy row: the defaults, and no route is cached (rules need the row). */
const cacheOf = (row: Row): TeamCachePolicy =>
  row.cacheEnabled === null ||
  row.cacheThreshold === null ||
  row.cacheTtlSeconds === null ||
  row.policyVersion === null
    ? DEFAULT_TEAM_CACHE
    : {
        enabled: row.cacheEnabled,
        defaultThreshold: row.cacheThreshold,
        defaultTtlSeconds: row.cacheTtlSeconds,
        version: row.policyVersion,
        rules: row.cacheRules,
      };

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
   * The key, its team, the team's budgets, its guardrail policy and its
   * cache policy (with the per-route rules as one JSON array) in one query. platform.budgets has at most one row per (team, period) and
   * team_policies one per team, so each LEFT JOIN adds at most one row; the
   * blocked topics come as one sorted array. Money and token limits come
   * back as text: exact, never a float.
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
              m.warn_pct           AS "monthlyWarnPct",
              p.pii_mode           AS "piiMode",
              p.pii_ttl_s          AS "piiTtlSeconds",
              p.store_prompts      AS "storePrompts",
              ARRAY(SELECT b.topic
                      FROM platform.blocked_topics b
                     WHERE b.team_id = t.id
                     ORDER BY b.topic) AS "blockedTopics",
              p.cache_enabled            AS "cacheEnabled",
              p.default_cache_threshold  AS "cacheThreshold",
              p.default_cache_ttl_s      AS "cacheTtlSeconds",
              -- Microseconds, not a JS Date (milliseconds): two changes within
              -- one millisecond must still be two versions.
              (extract(epoch FROM p.updated_at) * 1000000)::bigint::text AS "policyVersion",
              COALESCE((SELECT json_agg(json_build_object(
                                 'route', r.route, 'scope', r.scope,
                                 'threshold', r.threshold, 'ttlSeconds', r.ttl_s)
                               ORDER BY r.route)
                          FROM platform.cache_rules r
                         WHERE r.team_id = t.id), '[]'::json) AS "cacheRules"
         FROM platform.api_keys k
         JOIN platform.teams t ON t.id = k.team_id
         LEFT JOIN platform.budgets d ON d.team_id = t.id AND d.period = 'daily'
         LEFT JOIN platform.budgets m ON m.team_id = t.id AND m.period = 'monthly'
         LEFT JOIN platform.team_policies p ON p.team_id = t.id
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
      guardrails: guardrailsOf(row),
      cache: cacheOf(row),
    };
  }
}
