import { Errors } from '@tomato/core';
import { withTransaction, type PgPool } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import { teamsRepository } from '../teams/teams.repository';
import type { Budget, BudgetPeriod, BudgetUsage } from './budgets.model';
import { budgetsRepository } from './budgets.repository';
import { toBudgetDto } from './budgets.dto';

/**
 * Team budgets (§7). Only platform admins change them (a team must not
 * raise its own limit). Each change is audited, then every gateway is told
 * to re-read the team (`team.updated`): budgets travel with the cached key
 * record, so the new limit applies on the next request.
 */
export class BudgetsService {
  constructor(
    private readonly pool: PgPool,
    private readonly publisher: ConfigPublisher,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async put(
    teamId: string,
    period: BudgetPeriod,
    input: { limitInr: string | null; limitTokens: string | null; warnPct: number },
    actor: string,
  ): Promise<Budget> {
    const budget = await withTransaction(this.pool, async (db) => {
      if (!(await teamsRepository.findById(db, teamId))) {
        throw Errors.notFound('Team not found.', 'team_not_found');
      }
      const before = await budgetsRepository.findForUpdate(db, teamId, period);
      const after = await budgetsRepository.set(db, { teamId, period, ...input });
      await writeAudit(db, {
        actor,
        teamId,
        action: 'budget.set',
        entity: 'budget',
        entityId: period,
        ...(before && { before: toBudgetDto(before) }),
        after: toBudgetDto(after),
      });
      return after;
    });
    await this.publisher.publish({ type: 'team.updated', teamId });
    return budget;
  }

  async remove(teamId: string, period: BudgetPeriod, actor: string): Promise<void> {
    await withTransaction(this.pool, async (db) => {
      const before = await budgetsRepository.findForUpdate(db, teamId, period);
      if (!before) throw Errors.notFound('This team has no such budget.', 'budget_not_found');
      await budgetsRepository.remove(db, teamId, period);
      await writeAudit(db, {
        actor,
        teamId,
        action: 'budget.delete',
        entity: 'budget',
        entityId: period,
        before: toBudgetDto(before),
      });
    });
    await this.publisher.publish({ type: 'team.updated', teamId });
  }

  /** The team's limits and what it spent this IST day and month. */
  async overview(teamId: string): Promise<{ budgets: Budget[]; usage: BudgetUsage }> {
    if (!(await teamsRepository.findById(this.pool, teamId))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
    const [budgets, usage] = await Promise.all([
      budgetsRepository.listByTeam(this.pool, teamId),
      budgetsRepository.usage(this.pool, teamId, this.now()),
    ]);
    return { budgets, usage };
  }
}
