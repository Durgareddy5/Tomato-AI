/**
 * Usage: pnpm db:migrate
 * Applies pending SQL migrations from infra/migrations to DATABASE_URL.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { loadEnv } from '@tomato/core';
import { createLogger } from '@tomato/observability';
import { loadMigrations, runMigrations } from '../migrations';
import { createPgPool } from '../postgres';

const env = loadEnv(
  z.object({
    DATABASE_URL: z.url(),
    MIGRATIONS_DIR: z.string().optional(),
  }),
);

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = env.MIGRATIONS_DIR ?? path.resolve(here, '../../../../infra/migrations');

const logger = createLogger({ service: 'migrate', pretty: process.stdout.isTTY });
const pool = createPgPool({
  connectionString: env.DATABASE_URL,
  applicationName: 'migrate',
  max: 1,
  logger,
});

try {
  const migrations = await loadMigrations(migrationsDir);
  const result = await runMigrations(pool, migrations, logger);
  logger.info(
    { applied: result.applied.length, alreadyApplied: result.skipped.length },
    result.applied.length ? 'migrations complete' : 'database is up to date',
  );
} catch (error) {
  logger.error({ err: error }, 'migration failed');
  process.exitCode = 1;
} finally {
  await pool.end();
  logger.flush();
}
