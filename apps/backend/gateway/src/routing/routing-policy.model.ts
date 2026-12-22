/**
 * Routing policy models: rows of `platform.routing_policies` and
 * `platform.routing_policy_providers` (infra/migrations/003, 004), grouped.
 */
export type RoutingStrategy = 'cheapest' | 'fastest' | 'quality';
export type PolicyEntryRole = 'primary' | 'fallback' | 'shadow';

export interface PolicyEntry {
  position: number;
  provider: string;
  model: string;
  role: PolicyEntryRole;
  weight: number;
}

export interface RoutingPolicy {
  id: string;
  /** null = platform-wide policy. */
  teamId: string | null;
  /** null = the team's (or platform's) default for all routes. */
  route: string | null;
  strategy: RoutingStrategy;
  /** Total deadline for all attempts of one request (§6.4). */
  timeoutMs: number;
  /**
   * The row's updated_at, in microseconds since the epoch: part of cache
   * fingerprints, so a policy change invalidates (§9.6).
   */
  updatedAt: string;
  /** Sorted by position. */
  entries: PolicyEntry[];
}
