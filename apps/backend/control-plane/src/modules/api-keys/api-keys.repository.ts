import type { Queryable } from '@tomato/db';
import type { ApiKey } from './api-keys.model';

const COLUMNS = `id, team_id AS "teamId", name, key_hash AS "keyHash", prefix, rpm, status,
  last_used_at AS "lastUsedAt", created_at AS "createdAt", revoked_at AS "revokedAt"`;

export const apiKeysRepository = {
  async insert(
    db: Queryable,
    key: { id: string; teamId: string; name: string; keyHash: string; prefix: string; rpm: number },
  ): Promise<ApiKey> {
    const { rows } = await db.query<ApiKey>(
      `INSERT INTO platform.api_keys (id, team_id, name, key_hash, prefix, rpm)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${COLUMNS}`,
      [key.id, key.teamId, key.name, key.keyHash, key.prefix, key.rpm],
    );
    return rows[0]!;
  },

  async listByTeam(db: Queryable, teamId: string): Promise<ApiKey[]> {
    const { rows } = await db.query<ApiKey>(
      `SELECT ${COLUMNS} FROM platform.api_keys WHERE team_id = $1 ORDER BY created_at DESC`,
      [teamId],
    );
    return rows;
  },

  /**
   * Revokes in one statement; returns undefined if the key does not exist.
   * Revoking an already revoked key is a no-op that keeps the first revoked_at
   * (idempotent: a retried admin click changes nothing).
   */
  async revoke(db: Queryable, id: string): Promise<ApiKey | undefined> {
    const { rows } = await db.query<ApiKey>(
      `UPDATE platform.api_keys
          SET status = 'revoked', revoked_at = COALESCE(revoked_at, now())
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id],
    );
    return rows[0];
  },

  /** The team that owns the key (for access checks), or undefined. */
  async teamOf(db: Queryable, id: string): Promise<string | undefined> {
    const { rows } = await db.query<{ teamId: string }>(
      `SELECT team_id AS "teamId" FROM platform.api_keys WHERE id = $1`,
      [id],
    );
    return rows[0]?.teamId;
  },

  /** Locks the key for an update in the same transaction. */
  async findForUpdate(db: Queryable, id: string): Promise<ApiKey | undefined> {
    const { rows } = await db.query<ApiKey>(
      `SELECT ${COLUMNS} FROM platform.api_keys WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return rows[0];
  },

  async update(
    db: Queryable,
    id: string,
    change: { name?: string | undefined; rpm?: number | undefined },
  ): Promise<ApiKey> {
    const { rows } = await db.query<ApiKey>(
      `UPDATE platform.api_keys
          SET name = COALESCE($2, name), rpm = COALESCE($3, rpm)
        WHERE id = $1
        RETURNING ${COLUMNS}`,
      [id, change.name ?? null, change.rpm ?? null],
    );
    return rows[0]!;
  },
};
