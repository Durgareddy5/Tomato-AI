import type { Pool } from 'pg';
import type { ApiKeyRecord } from './auth.model';

export interface ApiKeyRepository {
  findByHash(keyHash: string): Promise<ApiKeyRecord | undefined>;
}

/** Read-only: the gateway never writes configuration (§13.2). */
export class PgApiKeyRepository implements ApiKeyRepository {
  constructor(private readonly pool: Pool) {}

  async findByHash(keyHash: string): Promise<ApiKeyRecord | undefined> {
    const { rows } = await this.pool.query<ApiKeyRecord>(
      `SELECT k.id      AS "keyId",
              k.prefix  AS "keyPrefix",
              k.status  AS "keyStatus",
              t.id      AS "teamId",
              t.name    AS "teamName",
              t.status  AS "teamStatus",
              k.rpm     AS "rpm"
         FROM platform.api_keys k
         JOIN platform.teams t ON t.id = k.team_id
        WHERE k.key_hash = $1`,
      [keyHash],
    );
    return rows[0];
  }
}
