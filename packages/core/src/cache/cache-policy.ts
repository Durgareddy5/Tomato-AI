/**
 * A team's semantic-cache policy (docs/ARCHITECTURE.md §9.1), as the gateway
 * enforces it and the control plane edits it. The bounds match the CHECK
 * constraints in infra/migrations/010_semantic_cache.sql.
 */

/**
 * Who may share a cached answer (§9.1):
 * - `none`: never cached (the default for every route);
 * - `team`: any request of the team with the same context;
 * - `user`: only the same end user (OpenAI `user` field or X-Tomato-User).
 */
export const CACHE_SCOPES = ['none', 'team', 'user'] as const;
export type CacheScope = (typeof CACHE_SCOPES)[number];

/** Cosine similarity a semantic match needs; never below 0.90 (§9.4). */
export const CACHE_THRESHOLD = { default: 0.95, min: 0.9, max: 1 } as const;
/** How long an entry is served, in seconds: 1 minute to 7 days. */
export const CACHE_TTL_SECONDS = { default: 3600, min: 60, max: 604_800 } as const;

/** The rule for every route of the team that has no rule of its own. */
export const CACHE_ALL_ROUTES = '*';

/**
 * What an X-Tomato-Route value (and so a cache rule's route) may be: 1-64
 * letters, digits, ".", "_" or "-", starting with a letter or digit. The
 * gateway, the admin API and the cache_rules CHECK all use this pattern.
 */
export const ROUTE_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface CacheRule {
  /** An X-Tomato-Route value, or CACHE_ALL_ROUTES. */
  route: string;
  scope: CacheScope;
  /** null = the team default. */
  threshold: number | null;
  ttlSeconds: number | null;
}

export interface TeamCachePolicy {
  enabled: boolean;
  defaultThreshold: number;
  defaultTtlSeconds: number;
  /**
   * The team policy's version (its updated_at). Part of every fingerprint:
   * any change to the team's policy or rules makes older entries unreachable.
   */
  version: string;
  rules: readonly CacheRule[];
}

/** A team without a policy row: caching on at team level, but no route opted in. */
export const DEFAULT_TEAM_CACHE: TeamCachePolicy = Object.freeze({
  enabled: true,
  defaultThreshold: CACHE_THRESHOLD.default,
  defaultTtlSeconds: CACHE_TTL_SECONDS.default,
  version: 'none',
  rules: Object.freeze([]) as readonly CacheRule[],
});

/** What applies to one request. */
export interface EffectiveCacheRule {
  scope: CacheScope;
  threshold: number;
  ttlSeconds: number;
  /** Which rule decided it: the route's own, '*', or none at all. */
  source: 'route' | 'all_routes' | 'none';
}

/** (team, route) -> (team, '*') -> not cached. */
export function resolveCacheRule(
  policy: TeamCachePolicy,
  route: string | undefined,
): EffectiveCacheRule {
  const own = route !== undefined ? policy.rules.find((r) => r.route === route) : undefined;
  const rule = own ?? policy.rules.find((r) => r.route === CACHE_ALL_ROUTES);
  if (!rule) {
    return {
      scope: 'none',
      threshold: policy.defaultThreshold,
      ttlSeconds: policy.defaultTtlSeconds,
      source: 'none',
    };
  }
  return {
    scope: rule.scope,
    threshold: rule.threshold ?? policy.defaultThreshold,
    ttlSeconds: rule.ttlSeconds ?? policy.defaultTtlSeconds,
    source: own ? 'route' : 'all_routes',
  };
}

export const isCacheScope = (value: unknown): value is CacheScope =>
  typeof value === 'string' && (CACHE_SCOPES as readonly string[]).includes(value);
