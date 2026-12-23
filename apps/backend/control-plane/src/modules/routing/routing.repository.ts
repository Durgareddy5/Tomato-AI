import type { Queryable } from '@tomato/db';
import type { RoutingEntry, RoutingPolicy, RoutingPolicyInput } from './routing.model';

interface Row {
  id: string;
  teamId: string | null;
  route: string | null;
  strategy: RoutingPolicy['strategy'];
  timeoutMs: number;
  updatedAt: Date;
  position: number | null;
  provider: string | null;
  model: string | null;
  role: RoutingEntry['role'] | null;
  weight: number | null;
}

function group(rows: Row[]): RoutingPolicy[] {
  const byId = new Map<string, RoutingPolicy>();
  for (const r of rows) {
    let p = byId.get(r.id);
    if (!p) {
      p = {
        id: r.id,
        teamId: r.teamId,
        route: r.route,
        strategy: r.strategy,
        timeoutMs: r.timeoutMs,
        updatedAt: r.updatedAt,
        entries: [],
      };
      byId.set(r.id, p);
    }
    // LEFT JOIN: a policy without entries gives one row of NULL entry columns.
    if (r.position !== null && r.provider && r.model && r.role && r.weight !== null) {
      p.entries.push({
        position: r.position,
        provider: r.provider,
        model: r.model,
        role: r.role,
        weight: r.weight,
      });
    }
  }
  return [...byId.values()];
}

const SELECT = `
  SELECT p.id, p.team_id AS "teamId", p.route, p.strategy, p.timeout_ms AS "timeoutMs",
         p.updated_at AS "updatedAt", e.position, e.provider, e.model, e.role, e.weight
    FROM platform.routing_policies p
    LEFT JOIN platform.routing_policy_providers e ON e.policy_id = p.id`;

/**
 * Routing policies as the gateway reads them (gateway routing-policy.repository.ts):
 * one row per (team, route), NULL route = the team's default, NULL team =
 * the platform default. Entries are ordered by position.
 */
export const routingRepository = {
  /** The team's policies (default first, then by route) and the platform default. */
  async forTeam(db: Queryable, teamId: string): Promise<RoutingPolicy[]> {
    const { rows } = await db.query<Row>(
      `${SELECT}
        WHERE p.team_id = $1 OR (p.team_id IS NULL AND p.route IS NULL)
        ORDER BY p.team_id NULLS FIRST, p.route NULLS FIRST, e.position`,
      [teamId],
    );
    return group(rows);
  },

  async findForUpdate(
    db: Queryable,
    teamId: string,
    route: string | null,
  ): Promise<RoutingPolicy | undefined> {
    // Lock the policy row first, then read it with its entries.
    const locked = await db.query<{ id: string }>(
      `SELECT id FROM platform.routing_policies
        WHERE team_id = $1 AND route IS NOT DISTINCT FROM $2
        FOR UPDATE`,
      [teamId, route],
    );
    const id = locked.rows[0]?.id;
    if (!id) return undefined;
    const { rows } = await db.query<Row>(`${SELECT} WHERE p.id = $1 ORDER BY e.position`, [id]);
    return group(rows)[0];
  },

  /**
   * Inserts or replaces the (team, route) policy and all of its entries.
   * The unique index is NULLS NOT DISTINCT (migration 003), so the team's
   * default (route NULL) conflicts too. Any UPDATE moves updated_at, which
   * is part of cache fingerprints (§9.6): a routing change invalidates them.
   */
  async put(db: Queryable, id: string, input: RoutingPolicyInput): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO platform.routing_policies (id, team_id, route, strategy, timeout_ms)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (team_id, route) DO UPDATE
         SET strategy = EXCLUDED.strategy, timeout_ms = EXCLUDED.timeout_ms
       RETURNING id`,
      [id, input.teamId, input.route, input.strategy, input.timeoutMs],
    );
    const policyId = rows[0]!.id;
    await db.query(`DELETE FROM platform.routing_policy_providers WHERE policy_id = $1`, [
      policyId,
    ]);
    const values: unknown[] = [];
    const all = [
      ...input.entries,
      ...(input.shadow
        ? [{ ...input.shadow, role: 'shadow' as const, weight: input.shadow.sample_pct }]
        : []),
    ];
    const tuples = all.map((e, i) => {
      values.push(policyId, i, e.provider, e.model, e.role, e.weight);
      const b = i * 6;
      return `($${b + 1}, $${b + 2}, $${b + 3}, $${b + 4}, $${b + 5}, $${b + 6})`;
    });
    await db.query(
      `INSERT INTO platform.routing_policy_providers (policy_id, position, provider, model, role, weight)
       VALUES ${tuples.join(', ')}`,
      values,
    );
    return policyId;
  },

  async remove(db: Queryable, policyId: string): Promise<void> {
    // Entries go with it (ON DELETE CASCADE).
    await db.query(`DELETE FROM platform.routing_policies WHERE id = $1`, [policyId]);
  },
};
