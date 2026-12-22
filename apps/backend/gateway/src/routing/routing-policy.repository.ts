import type { Queryable } from '@tomato/db';
import type { PolicyEntry, RoutingPolicy } from './routing-policy.model';

interface Row {
  id: string;
  teamId: string | null;
  route: string | null;
  strategy: RoutingPolicy['strategy'];
  timeoutMs: number;
  updatedAt: string;
  position: number | null;
  provider: string | null;
  model: string | null;
  role: PolicyEntry['role'] | null;
  weight: number | null;
}

/**
 * Loads every routing policy with its ordered entries in ONE query. There
 * are few policies (a handful per team), so the gateway keeps all of them in
 * memory and never queries Postgres per request (§5.2).
 */
export async function loadRoutingPolicies(db: Queryable): Promise<RoutingPolicy[]> {
  const { rows } = await db.query<Row>(
    `SELECT p.id, p.team_id AS "teamId", p.route, p.strategy, p.timeout_ms AS "timeoutMs",
            -- Microseconds (text): a JS Date would round to milliseconds.
            (extract(epoch FROM p.updated_at) * 1000000)::bigint::text AS "updatedAt",
            e.position, e.provider, e.model, e.role, e.weight
       FROM platform.routing_policies p
       LEFT JOIN platform.routing_policy_providers e ON e.policy_id = p.id
      ORDER BY p.id, e.position`,
  );
  const byId = new Map<string, RoutingPolicy>();
  for (const r of rows) {
    let policy = byId.get(r.id);
    if (!policy) {
      policy = {
        id: r.id,
        teamId: r.teamId,
        route: r.route,
        strategy: r.strategy,
        timeoutMs: r.timeoutMs,
        updatedAt: r.updatedAt,
        entries: [],
      };
      byId.set(r.id, policy);
    }
    // LEFT JOIN: a policy with no entries yields one row of NULL entry columns.
    if (r.position !== null && r.provider && r.model && r.role && r.weight !== null) {
      policy.entries.push({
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
