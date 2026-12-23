import { Errors, newId, type CacheRule } from '@tomato/core';
import { withTransaction, type PgPool, type Queryable } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import type { ApiKeysService, IssuedKey } from '../api-keys/api-keys.service';
import { apiKeysRepository } from '../api-keys/api-keys.repository';
import { authRepository } from '../auth/auth.repository';
import { budgetsRepository } from '../budgets/budgets.repository';
import { cachePolicyRepository, type CacheSettings } from '../policies/cache-policy.repository';
import { policiesRepository, type GuardrailSettings } from '../policies/policies.repository';
import { teamsRepository } from './teams.repository';
import type { Team, TeamStatus } from './teams.model';

export type Guardrails = GuardrailSettings & { blockedTopics: string[] };

/** API (and audit) shape: snake_case, like the rest of the admin API. */
export const toGuardrailsDto = (g: Guardrails) => ({
  pii_mode: g.piiMode,
  pii_ttl_s: g.piiTtlSeconds,
  store_prompts: g.storePrompts,
  blocked_topics: g.blockedTopics,
});

export type CachePolicy = CacheSettings & { rules: CacheRule[] };

/** API (and audit) shape of a team's cache policy (§9.1). */
export const toCacheDto = (c: CachePolicy) => ({
  enabled: c.enabled,
  threshold: c.defaultThreshold,
  ttl_s: c.defaultTtlSeconds,
  rules: c.rules.map((r) => ({
    route: r.route,
    scope: r.scope,
    threshold: r.threshold,
    ttl_s: r.ttlSeconds,
  })),
});

async function readCache(db: Queryable, teamId: string, forUpdate = false): Promise<CachePolicy> {
  const settings = await cachePolicyRepository.getSettings(db, teamId, forUpdate);
  return { ...settings, rules: await cachePolicyRepository.listRules(db, teamId) };
}

export interface CreateTeamInput {
  name: string;
  /** RPM of the team's first key. */
  rpm?: number | undefined;
  /** Monthly ₹ limit; undefined = no limit. */
  budgetInr?: number | undefined;
  blockedTopics?: readonly string[] | undefined;
  /** A first cache rule (§9.1); none = not cached until an admin adds one. */
  cacheRule?: CacheRule | undefined;
}

export class TeamsService {
  constructor(
    private readonly pool: PgPool,
    private readonly apiKeys: ApiKeysService,
    private readonly publisher: ConfigPublisher,
  ) {}

  /**
   * Creates a team ready to call the gateway: policy row, optional blocked
   * topics and budget, and its first API key, all in ONE transaction. Either
   * everything exists or nothing does: never a team without a key, or a key
   * whose budget was silently not saved.
   */
  async createTeam(
    input: CreateTeamInput,
    actor: string,
  ): Promise<{ team: Team; issued: IssuedKey }> {
    try {
      return await withTransaction(this.pool, async (db) => {
        const team = await teamsRepository.insert(db, { id: newId(), name: input.name });
        await policiesRepository.ensureTeamPolicy(db, team.id);
        await policiesRepository.addBlockedTopics(db, team.id, input.blockedTopics ?? []);
        if (input.cacheRule) await cachePolicyRepository.putRule(db, team.id, input.cacheRule);
        if (input.budgetInr !== undefined) {
          await budgetsRepository.upsert(db, {
            teamId: team.id,
            period: 'monthly',
            // numeric(14,4): send a decimal string, never let a float reach money columns
            limitInr: input.budgetInr.toFixed(4),
          });
        }
        await writeAudit(db, {
          actor,
          teamId: team.id,
          action: 'team.create',
          entity: 'team',
          entityId: team.id,
          after: {
            name: team.name,
            budget_inr: input.budgetInr ?? null,
            blocked_topics: input.blockedTopics ?? [],
            ...(input.cacheRule && {
              cache_rule: { route: input.cacheRule.route, scope: input.cacheRule.scope },
            }),
          },
        });
        const issued = await this.apiKeys.issueIn(db, { teamId: team.id, rpm: input.rpm }, actor);
        return { team, issued };
      });
    } catch (error) {
      const pgError = error as { code?: string; constraint?: string };
      if (pgError.code === '23505' && pgError.constraint === 'teams_name_key') {
        throw Errors.invalidRequest(
          `A team named "${input.name}" already exists.`,
          'name',
          'team_exists',
        );
      }
      throw error;
    }
  }

  list(): Promise<Team[]> {
    return teamsRepository.list(this.pool);
  }

  async get(id: string) {
    const team = await teamsRepository.findById(this.pool, id);
    if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
    const [keys, budgets, blockedTopics] = await Promise.all([
      apiKeysRepository.listByTeam(this.pool, id),
      budgetsRepository.listByTeam(this.pool, id),
      policiesRepository.listBlockedTopics(this.pool, id),
    ]);
    return { team, keys, budgets, blockedTopics };
  }

  /** The team's members and their roles (managed by the seed: no invitation flow yet, §22). */
  async members(id: string) {
    if (!(await teamsRepository.findById(this.pool, id))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
    return authRepository.members(this.pool, id);
  }

  /** A team's guardrail policy (§8): PII mode and TTL, previews, blocked topics. */
  async getGuardrails(id: string): Promise<Guardrails> {
    const team = await teamsRepository.findById(this.pool, id);
    if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
    const [settings, blockedTopics] = await Promise.all([
      policiesRepository.getGuardrails(this.pool, id),
      policiesRepository.listBlockedTopics(this.pool, id),
    ]);
    return { ...settings, blockedTopics };
  }

  /**
   * Changes the fields given, in one transaction with its audit entry, then
   * tells every gateway (team.updated): their cached key records, which
   * carry the policy, are dropped and re-read on the next request.
   */
  async updateGuardrails(
    id: string,
    changes: Partial<GuardrailSettings> & { blockedTopics?: readonly string[] | undefined },
    actor: string,
  ): Promise<Guardrails> {
    const after = await withTransaction(this.pool, async (db) => {
      const team = await teamsRepository.findByIdForUpdate(db, id);
      if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
      await policiesRepository.ensureTeamPolicy(db, id);
      const before: Guardrails = {
        ...(await policiesRepository.getGuardrails(db, id, true)),
        blockedTopics: await policiesRepository.listBlockedTopics(db, id),
      };
      await policiesRepository.updateGuardrails(db, id, changes);
      if (changes.blockedTopics) {
        await policiesRepository.replaceBlockedTopics(db, id, changes.blockedTopics);
      }
      const now: Guardrails = {
        ...(await policiesRepository.getGuardrails(db, id)),
        blockedTopics: await policiesRepository.listBlockedTopics(db, id),
      };
      await writeAudit(db, {
        actor,
        teamId: id,
        action: 'guardrails.update',
        entity: 'team_policy',
        entityId: id,
        before: toGuardrailsDto(before),
        after: toGuardrailsDto(now),
      });
      return now;
    });
    await this.publisher.publish({ type: 'team.updated', teamId: id });
    return after;
  }

  /** Suspending a team cuts off all its keys at once, on every gateway. */
  async setStatus(id: string, status: TeamStatus, actor: string): Promise<Team> {
    const team = await withTransaction(this.pool, async (db) => {
      const before = await teamsRepository.findByIdForUpdate(db, id);
      if (!before) throw Errors.notFound('Team not found.', 'team_not_found');
      if (before.status === status) return before;
      const after = await teamsRepository.setStatus(db, id, status);
      await writeAudit(db, {
        actor,
        teamId: id,
        action: 'team.status',
        entity: 'team',
        entityId: id,
        before: { status: before.status },
        after: { status },
      });
      return after;
    });
    await this.publisher.publish({ type: 'team.updated', teamId: id });
    return team;
  }

  /** A team's cache policy (§9.1): defaults and per-route rules. */
  async getCache(id: string): Promise<CachePolicy> {
    const team = await teamsRepository.findById(this.pool, id);
    if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
    return readCache(this.pool, id);
  }

  /** Changes the team defaults given. */
  updateCache(id: string, changes: Partial<CacheSettings>, actor: string): Promise<CachePolicy> {
    return this.changeCache(id, actor, 'cache.update', async (db) => {
      await cachePolicyRepository.updateSettings(db, id, changes);
    });
  }

  /** Creates or replaces one route's rule (route '*' = every other route). */
  putCacheRule(id: string, rule: CacheRule, actor: string): Promise<CachePolicy> {
    return this.changeCache(id, actor, 'cache.rule.put', async (db) => {
      await cachePolicyRepository.putRule(db, id, rule);
    });
  }

  /** Removes one route's rule: the route falls back to '*', or is not cached. */
  deleteCacheRule(id: string, route: string, actor: string): Promise<CachePolicy> {
    return this.changeCache(id, actor, 'cache.rule.delete', async (db) => {
      if (!(await cachePolicyRepository.deleteRule(db, id, route))) {
        throw Errors.notFound(`No cache rule for route "${route}".`, 'cache_rule_not_found');
      }
    });
  }

  /**
   * Deletes every cached answer of the team. The policy version moves too,
   * so the exact-match copies in Redis (which this service does not reach)
   * become unreachable at once and expire on their own.
   */
  async purgeCache(id: string, actor: string): Promise<{ deleted: number }> {
    let deleted = 0;
    await this.changeCache(id, actor, 'cache.purge', async (db) => {
      deleted = await cachePolicyRepository.purgeEntries(db, id);
      return { purged_entries: deleted };
    });
    return { deleted };
  }

  /**
   * Every cache change: one transaction with its audit entry, a new policy
   * version (so no answer cached under the old policy is served again; §9.6),
   * then team.updated, so every gateway re-reads the policy.
   */
  private async changeCache(
    id: string,
    actor: string,
    action: string,
    /** May return extra facts for the audit entry's `after`. */
    change: (db: Queryable) => Promise<Record<string, unknown> | void>,
  ): Promise<CachePolicy> {
    const after = await withTransaction(this.pool, async (db) => {
      const team = await teamsRepository.findByIdForUpdate(db, id);
      if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
      await policiesRepository.ensureTeamPolicy(db, id);
      const before = await readCache(db, id, true);
      const facts = await change(db);
      await cachePolicyRepository.newVersion(db, id);
      const now = await readCache(db, id);
      await writeAudit(db, {
        actor,
        teamId: id,
        action,
        entity: 'team_policy',
        entityId: id,
        before: toCacheDto(before),
        after: { ...toCacheDto(now), ...facts },
      });
      return now;
    });
    await this.publisher.publish({ type: 'team.updated', teamId: id });
    return after;
  }
}
