import { Errors, generateApiKey, hashApiKey, newId } from '@tomato/core';
import { withTransaction, type PgPool, type Queryable } from '@tomato/db';
import { writeAudit } from '../../common/audit/audit.repository';
import type { ConfigPublisher } from '../../common/events/config-publisher';
import { teamsRepository } from '../teams/teams.repository';
import { apiKeysRepository } from './api-keys.repository';
import type { ApiKey } from './api-keys.model';

export const DEFAULT_RPM = 60;

export interface IssuedKey {
  key: ApiKey;
  /** The raw key. Returned once, never stored, never logged. */
  rawKey: string;
}

export class ApiKeysService {
  constructor(
    private readonly pool: PgPool,
    private readonly pepper: string,
    private readonly publisher: ConfigPublisher,
  ) {}

  /** Issues a key inside a caller's transaction (used when creating a team). */
  async issueIn(
    db: Queryable,
    input: { teamId: string; name?: string | undefined; rpm?: number | undefined },
    actor: string,
  ): Promise<IssuedKey> {
    const { key: rawKey, prefix } = generateApiKey();
    const key = await apiKeysRepository.insert(db, {
      id: newId(),
      teamId: input.teamId,
      name: input.name ?? 'default',
      keyHash: hashApiKey(rawKey, this.pepper),
      prefix,
      rpm: input.rpm ?? DEFAULT_RPM,
    });
    await writeAudit(db, {
      actor,
      teamId: input.teamId,
      action: 'api_key.create',
      entity: 'api_key',
      entityId: key.id,
      after: { name: key.name, prefix: key.prefix, rpm: key.rpm },
    });
    return { key, rawKey };
  }

  async issue(
    teamId: string,
    input: { name?: string | undefined; rpm?: number | undefined },
    actor: string,
  ): Promise<IssuedKey> {
    return withTransaction(this.pool, async (db) => {
      const team = await teamsRepository.findById(db, teamId);
      if (!team) throw Errors.notFound('Team not found.', 'team_not_found');
      return this.issueIn(db, { teamId, ...input }, actor);
    });
  }

  list(teamId: string): Promise<ApiKey[]> {
    return apiKeysRepository.listByTeam(this.pool, teamId);
  }

  teamOf(keyId: string): Promise<string | undefined> {
    return apiKeysRepository.teamOf(this.pool, keyId);
  }

  /**
   * Renames a key or changes its RPM. A revoked key stays revoked (it can
   * be renamed, not limited: it serves nothing). Gateways cache key records,
   * so `team.updated` makes every gateway re-read the team's keys now.
   */
  async update(
    keyId: string,
    change: { name?: string | undefined; rpm?: number | undefined },
    actor: string,
  ): Promise<ApiKey> {
    const key = await withTransaction(this.pool, async (db) => {
      const before = await apiKeysRepository.findForUpdate(db, keyId);
      if (!before) throw Errors.notFound('API key not found.', 'api_key_not_found');
      if (change.rpm !== undefined && before.status === 'revoked') {
        throw Errors.invalidRequest('rpm: a revoked key serves no requests.', 'rpm', 'key_revoked');
      }
      const after = await apiKeysRepository.update(db, keyId, change);
      await writeAudit(db, {
        actor,
        teamId: after.teamId,
        action: 'api_key.update',
        entity: 'api_key',
        entityId: after.id,
        before: { name: before.name, rpm: before.rpm },
        after: { name: after.name, rpm: after.rpm },
      });
      return after;
    });
    await this.publisher.publish({ type: 'team.updated', teamId: key.teamId });
    return key;
  }

  /**
   * Revokes a key and tells every gateway to forget it now (§5.2).
   * Order matters: commit first, then publish, so a gateway that re-reads
   * after the message can only see `revoked`.
   */
  async revoke(keyId: string, actor: string): Promise<ApiKey> {
    const key = await withTransaction(this.pool, async (db) => {
      const revoked = await apiKeysRepository.revoke(db, keyId);
      if (!revoked) throw Errors.notFound('API key not found.', 'api_key_not_found');
      await writeAudit(db, {
        actor,
        teamId: revoked.teamId,
        action: 'api_key.revoke',
        entity: 'api_key',
        entityId: revoked.id,
        after: { status: revoked.status, revoked_at: revoked.revokedAt },
      });
      return revoked;
    });
    await this.publisher.publish({ type: 'api_key.revoked', keyHash: key.keyHash });
    return key;
  }
}
