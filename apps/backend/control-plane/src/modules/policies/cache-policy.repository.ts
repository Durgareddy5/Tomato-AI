import { CACHE_THRESHOLD, CACHE_TTL_SECONDS, type CacheRule } from '@tomato/core';
import type { Queryable } from '@tomato/db';

/** The team_policies columns of §9.1 (route rules are rows of their own). */
export interface CacheSettings {
  enabled: boolean;
  defaultThreshold: number;
  defaultTtlSeconds: number;
}

export const cachePolicyRepository = {
  /**
   * The team's cache defaults, locked for update when `forUpdate` (call
   * inside a transaction). A team without a policy row reads as the defaults.
   */
  async getSettings(db: Queryable, teamId: string, forUpdate = false): Promise<CacheSettings> {
    const { rows } = await db.query<CacheSettings>(
      `SELECT cache_enabled           AS "enabled",
              default_cache_threshold AS "defaultThreshold",
              default_cache_ttl_s     AS "defaultTtlSeconds"
         FROM platform.team_policies WHERE team_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [teamId],
    );
    return (
      rows[0] ?? {
        enabled: true,
        defaultThreshold: CACHE_THRESHOLD.default,
        defaultTtlSeconds: CACHE_TTL_SECONDS.default,
      }
    );
  },

  /** Changes only the settings given. */
  async updateSettings(
    db: Queryable,
    teamId: string,
    changes: Partial<CacheSettings>,
  ): Promise<void> {
    await db.query(
      `UPDATE platform.team_policies
          SET cache_enabled           = COALESCE($2, cache_enabled),
              default_cache_threshold = COALESCE($3, default_cache_threshold),
              default_cache_ttl_s     = COALESCE($4, default_cache_ttl_s)
        WHERE team_id = $1`,
      [
        teamId,
        changes.enabled ?? null,
        changes.defaultThreshold ?? null,
        changes.defaultTtlSeconds ?? null,
      ],
    );
  },

  /**
   * Moves the policy's updated_at (the touch trigger sets it to now()). That
   * time is in every cache fingerprint (§9.6), so the team's existing
   * entries, in Postgres and in Redis, can no longer be found.
   */
  async newVersion(db: Queryable, teamId: string): Promise<void> {
    await db.query(`UPDATE platform.team_policies SET updated_at = now() WHERE team_id = $1`, [
      teamId,
    ]);
  },

  async listRules(db: Queryable, teamId: string): Promise<CacheRule[]> {
    const { rows } = await db.query<CacheRule>(
      `SELECT route, scope, threshold, ttl_s AS "ttlSeconds"
         FROM platform.cache_rules WHERE team_id = $1 ORDER BY route`,
      [teamId],
    );
    return rows;
  },

  /** Creates or replaces the rule of one route. */
  async putRule(db: Queryable, teamId: string, rule: CacheRule): Promise<void> {
    await db.query(
      `INSERT INTO platform.cache_rules (team_id, route, scope, threshold, ttl_s)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (team_id, route) DO UPDATE
         SET scope = EXCLUDED.scope, threshold = EXCLUDED.threshold, ttl_s = EXCLUDED.ttl_s`,
      [teamId, rule.route, rule.scope, rule.threshold, rule.ttlSeconds],
    );
  },

  /** false when the route had no rule. */
  async deleteRule(db: Queryable, teamId: string, route: string): Promise<boolean> {
    const { rowCount } = await db.query(
      `DELETE FROM platform.cache_rules WHERE team_id = $1 AND route = $2`,
      [teamId, route],
    );
    return (rowCount ?? 0) > 0;
  },

  /** Deletes every cached answer of the team; returns how many there were. */
  async purgeEntries(db: Queryable, teamId: string): Promise<number> {
    const { rowCount } = await db.query(`DELETE FROM platform.semantic_cache WHERE team_id = $1`, [
      teamId,
    ]);
    return rowCount ?? 0;
  },
};
