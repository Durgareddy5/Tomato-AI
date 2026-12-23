import { Errors, newId } from '@tomato/core';
import { withTransaction, type PgPool } from '@tomato/db';
import { MODEL_CATALOG } from '@tomato/providers';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import { teamsRepository } from '../teams/teams.repository';
import type { RoutingPolicy, RoutingPolicyInput } from './routing.model';
import { routingRepository } from './routing.repository';
import { toRoutingDto } from './routing.dto';

/**
 * Models a policy may name: the real catalog (§6.1). Mock models are for the
 * load test only and are never offered here (a policy is real traffic).
 */
const ROUTABLE = new Map(MODEL_CATALOG.filter((m) => m.provider !== 'mock').map((m) => [m.id, m]));

/**
 * A team's routing policies (§6.1). Lookup order in the gateway:
 * (team, route) -> (team, default) -> platform default; deleting a policy
 * falls back to the next one. After each committed change every gateway
 * reloads its policies (`policy.updated`).
 */
export class RoutingService {
  constructor(
    private readonly pool: PgPool,
    private readonly publisher: ConfigPublisher,
  ) {}

  async forTeam(teamId: string): Promise<RoutingPolicy[]> {
    if (!(await teamsRepository.findById(this.pool, teamId))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
    return routingRepository.forTeam(this.pool, teamId);
  }

  async put(input: RoutingPolicyInput, actor: string): Promise<RoutingPolicy> {
    const check = (e: { provider: string; model: string }, at: string) => {
      const spec = ROUTABLE.get(e.model);
      if (!spec) {
        throw Errors.invalidRequest(
          `${at}.model: "${e.model}" is not a model the gateway can route to.`,
          `${at}.model`,
          'unknown_model',
        );
      }
      if (spec.provider !== e.provider) {
        throw Errors.invalidRequest(
          `${at}.provider: ${e.model} is served by ${spec.provider}.`,
          `${at}.provider`,
          'provider_mismatch',
        );
      }
    };
    input.entries.forEach((e, i) => check(e, `entries.${i}`));
    if (input.shadow) check(input.shadow, 'shadow');
    const policy = await withTransaction(this.pool, async (db) => {
      if (!(await teamsRepository.findById(db, input.teamId))) {
        throw Errors.notFound('Team not found.', 'team_not_found');
      }
      const before = await routingRepository.findForUpdate(db, input.teamId, input.route);
      await routingRepository.put(db, before?.id ?? newId(), input);
      const after = (await routingRepository.findForUpdate(db, input.teamId, input.route))!;
      await writeAudit(db, {
        actor,
        teamId: input.teamId,
        action: 'routing.set',
        entity: 'routing_policy',
        entityId: after.id,
        ...(before && { before: toRoutingDto(before) }),
        after: toRoutingDto(after),
      });
      return after;
    });
    await this.publisher.publish({ type: 'policy.updated', teamId: input.teamId });
    return policy;
  }

  async remove(teamId: string, route: string | null, actor: string): Promise<void> {
    await withTransaction(this.pool, async (db) => {
      const before = await routingRepository.findForUpdate(db, teamId, route);
      if (!before) {
        throw Errors.notFound('This team has no such routing policy.', 'routing_policy_not_found');
      }
      await routingRepository.remove(db, before.id);
      await writeAudit(db, {
        actor,
        teamId,
        action: 'routing.delete',
        entity: 'routing_policy',
        entityId: before.id,
        before: toRoutingDto(before),
      });
    });
    await this.publisher.publish({ type: 'policy.updated', teamId });
  }
}
