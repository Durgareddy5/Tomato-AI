/**
 * Creates (or reuses) a team and issues a new API key for local development.
 *   pnpm dev:key [team-name] [rpm]
 * The raw key is printed once and never stored; only its HMAC hash is.
 * Phase 2 replaces this with the control plane (POST /api/eval/team, admin UI).
 */
import { generateApiKey, hashApiKey, newId } from '@tomato/core';
import { createPgPool, withTransaction } from '@tomato/db';

const pepper = process.env.KEY_HASH_PEPPER;
const databaseUrl = process.env.DATABASE_URL;
if (!pepper || !databaseUrl) throw new Error('KEY_HASH_PEPPER and DATABASE_URL must be set (.env)');

const teamName = process.argv[2] ?? 'dev';
const rpm = Number(process.argv[3] ?? 60);

const pool = createPgPool({ connectionString: databaseUrl, applicationName: 'create-dev-key' });
try {
  const { key, prefix } = generateApiKey();
  const teamId = await withTransaction(pool, async (client) => {
    const team = await client.query<{ id: string }>(
      `INSERT INTO platform.teams (id, name) VALUES ($1, $2)
       ON CONFLICT (name) DO UPDATE SET name = EXCLUDED.name
       RETURNING id`,
      [newId(), teamName],
    );
    const id = team.rows[0]!.id;
    await client.query(
      `INSERT INTO platform.api_keys (id, team_id, key_hash, prefix, rpm) VALUES ($1, $2, $3, $4, $5)`,
      [newId(), id, hashApiKey(key, pepper), prefix, rpm],
    );
    return id;
  });
  console.log(`team:    ${teamName} (${teamId})`);
  console.log(`api key: ${key}`);
  console.log('Shown once. Store it now; only its hash is kept.');
} finally {
  await pool.end();
}
