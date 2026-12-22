import type { Logger } from '@tomato/observability';
import type { RoutingPolicy } from './routing-policy.model';

export type PolicyLoader = () => Promise<RoutingPolicy[]>;

const keyOf = (teamId: string | null, route: string | null) => `${teamId ?? '*'}|${route ?? '*'}`;

/**
 * In-memory routing policies (§5.2, §6.1).
 *
 * Lookup order: (team, route) -> (team, default) -> (platform, default).
 * Reloads replace the whole map in one assignment, so a request never sees a
 * half-loaded set. Concurrent reload calls share one database read.
 */
export class PolicyStore {
  private policies = new Map<string, RoutingPolicy>();
  private reloading: Promise<void> | undefined;

  constructor(
    private readonly load: PolicyLoader,
    private readonly logger?: Logger,
  ) {}

  /** Must succeed once at startup: without a platform default, "auto" cannot route. */
  async init(): Promise<void> {
    await this.reload();
    if (!this.policies.has(keyOf(null, null))) {
      throw new Error('No platform default routing policy found (migration 003 seeds one).');
    }
  }

  reload(): Promise<void> {
    if (!this.reloading) {
      this.reloading = this.load()
        .then((list) => {
          const next = new Map<string, RoutingPolicy>();
          for (const p of list) next.set(keyOf(p.teamId, p.route), p);
          this.policies = next;
          this.logger?.info({ policies: next.size }, 'routing policies loaded');
        })
        .finally(() => {
          this.reloading = undefined;
        });
    }
    return this.reloading;
  }

  resolve(teamId: string, route: string | undefined): RoutingPolicy {
    const policy =
      (route !== undefined ? this.policies.get(keyOf(teamId, route)) : undefined) ??
      this.policies.get(keyOf(teamId, null)) ??
      this.policies.get(keyOf(null, null));
    if (!policy) throw new Error('PolicyStore used before init()');
    return policy;
  }
}
