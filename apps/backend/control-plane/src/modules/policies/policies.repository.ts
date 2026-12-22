import { DEFAULT_GUARDRAILS, newId, type PiiMode } from '@tomato/core';
import type { Queryable } from '@tomato/db';

/** The team_policies columns of §8 (blocked topics are rows of their own). */
export interface GuardrailSettings {
  piiMode: PiiMode;
  piiTtlSeconds: number;
  storePrompts: boolean;
}

export const policiesRepository = {
  /** Every team has exactly one guardrail policy row (§13.3). */
  async ensureTeamPolicy(db: Queryable, teamId: string): Promise<void> {
    await db.query(
      `INSERT INTO platform.team_policies (team_id) VALUES ($1) ON CONFLICT (team_id) DO NOTHING`,
      [teamId],
    );
  },

  /** Stored as text now; the guardrail stage embeds them for matching (§8.3, Phase 7). */
  async addBlockedTopics(db: Queryable, teamId: string, topics: readonly string[]): Promise<void> {
    if (topics.length === 0) return;
    await db.query(
      `INSERT INTO platform.blocked_topics (id, team_id, topic)
       SELECT * FROM unnest($1::uuid[], $2::uuid[], $3::text[])
       ON CONFLICT (team_id, topic) DO NOTHING`,
      [topics.map(() => newId()), topics.map(() => teamId), topics],
    );
  },

  /**
   * The team's settings, locked for update when `forUpdate` (call inside a
   * transaction). A team without a policy row reads as the table defaults.
   */
  async getGuardrails(
    db: Queryable,
    teamId: string,
    forUpdate = false,
  ): Promise<GuardrailSettings> {
    const { rows } = await db.query<GuardrailSettings>(
      `SELECT pii_mode AS "piiMode", pii_ttl_s AS "piiTtlSeconds", store_prompts AS "storePrompts"
         FROM platform.team_policies WHERE team_id = $1${forUpdate ? ' FOR UPDATE' : ''}`,
      [teamId],
    );
    const { piiMode, piiTtlSeconds, storePrompts } = DEFAULT_GUARDRAILS;
    return rows[0] ?? { piiMode, piiTtlSeconds, storePrompts };
  },

  /** Changes only the settings given. */
  async updateGuardrails(
    db: Queryable,
    teamId: string,
    changes: Partial<GuardrailSettings>,
  ): Promise<void> {
    await db.query(
      `UPDATE platform.team_policies
          SET pii_mode      = COALESCE($2, pii_mode),
              pii_ttl_s     = COALESCE($3, pii_ttl_s),
              store_prompts = COALESCE($4, store_prompts)
        WHERE team_id = $1`,
      [
        teamId,
        changes.piiMode ?? null,
        changes.piiTtlSeconds ?? null,
        changes.storePrompts ?? null,
      ],
    );
  },

  /** Replaces the whole list (embeddings arrive with §8.3's similarity matching). */
  async replaceBlockedTopics(
    db: Queryable,
    teamId: string,
    topics: readonly string[],
  ): Promise<void> {
    await db.query(`DELETE FROM platform.blocked_topics WHERE team_id = $1`, [teamId]);
    await policiesRepository.addBlockedTopics(db, teamId, topics);
  },

  async listBlockedTopics(db: Queryable, teamId: string): Promise<string[]> {
    const { rows } = await db.query<{ topic: string }>(
      `SELECT topic FROM platform.blocked_topics WHERE team_id = $1 ORDER BY topic`,
      [teamId],
    );
    return rows.map((r) => r.topic);
  },
};
