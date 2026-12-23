/**
 * Routing policies (§6.1): rows of `platform.routing_policies` with their
 * ordered `routing_policy_providers` (migration 003).
 */
export type RoutingStrategy = 'cheapest' | 'fastest' | 'quality';
export type RoutingRole = 'primary' | 'fallback' | 'shadow';

export interface RoutingEntry {
  position: number;
  provider: string;
  model: string;
  role: RoutingRole;
  weight: number;
}

export interface RoutingPolicy {
  id: string;
  /** null = the platform default. */
  teamId: string | null;
  /** null = the team's (or platform's) default for every route. */
  route: string | null;
  strategy: RoutingStrategy;
  timeoutMs: number;
  updatedAt: Date;
  entries: RoutingEntry[];
}

export interface RoutingPolicyInput {
  teamId: string;
  route: string | null;
  strategy: RoutingStrategy;
  timeoutMs: number;
  /** In order: position = index. */
  entries: Array<{ provider: string; model: string; role: 'primary' | 'fallback'; weight: number }>;
  /** Shadow traffic (§11.3): stored as an entry with role 'shadow', weight = sample %. */
  shadow: { provider: string; model: string; sample_pct: number } | null;
}
