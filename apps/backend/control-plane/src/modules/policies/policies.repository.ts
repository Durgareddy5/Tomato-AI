import { newId } from '@tomato/core';
import type { Queryable } from '@tomato/db';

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

  async listBlockedTopics(db: Queryable, teamId: string): Promise<string[]> {
    const { rows } = await db.query<{ topic: string }>(
      `SELECT topic FROM platform.blocked_topics WHERE team_id = $1 ORDER BY topic`,
      [teamId],
    );
    return rows.map((r) => r.topic);
  },
};
