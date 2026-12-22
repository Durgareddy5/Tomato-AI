import { Errors, newId } from '@tomato/core';
import { withTransaction, type PgPool } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import type { ApiKeysService, IssuedKey } from '../api-keys/api-keys.service';
import { apiKeysRepository } from '../api-keys/api-keys.repository';
import { budgetsRepository } from '../budgets/budgets.repository';
import { policiesRepository } from '../policies/policies.repository';
import { teamsRepository } from './teams.repository';
import type { Team, TeamStatus } from './teams.types';

export interface CreateTeamInput {
  name: string;
  /** RPM of the team's first key. */
  rpm?: number | undefined;
  /** Monthly ₹ limit; undefined = no limit. */
  budgetInr?: number | undefined;
  blockedTopics?: readonly string[] | undefined;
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
}
