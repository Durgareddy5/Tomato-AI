import type { RoutingPolicy } from './routing.model';

export interface RoutingPolicyDto {
  id: string;
  /** "platform": the default every team inherits; "team": this team's own. */
  scope: 'platform' | 'team';
  /** null = every route without its own policy. */
  route: string | null;
  strategy: RoutingPolicy['strategy'];
  timeout_ms: number;
  updated_at: string;
  /** Served entries only (primary, fallback); the shadow model is apart. */
  entries: Array<{ provider: string; model: string; role: string; weight: number }>;
  /** Shadow traffic (§11.3); null = none. */
  shadow: { provider: string; model: string; sample_pct: number } | null;
}

export const toRoutingDto = (p: RoutingPolicy): RoutingPolicyDto => ({
  id: p.id,
  scope: p.teamId === null ? 'platform' : 'team',
  route: p.route,
  strategy: p.strategy,
  timeout_ms: p.timeoutMs,
  updated_at: p.updatedAt.toISOString(),
  entries: p.entries
    .filter((e) => e.role !== 'shadow')
    .map((e) => ({
      provider: e.provider,
      model: e.model,
      role: e.role,
      weight: e.weight,
    })),
  shadow: shadowOf(p),
});

function shadowOf(p: RoutingPolicy): RoutingPolicyDto['shadow'] {
  const e = p.entries.find((x) => x.role === 'shadow');
  return e ? { provider: e.provider, model: e.model, sample_pct: e.weight } : null;
}
