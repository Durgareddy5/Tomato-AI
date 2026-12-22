import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '@tomato/observability';
import type { PgPool } from './postgres';

export interface Migration {
  version: string; // "001"
  name: string; // "001_foundation.sql"
  sql: string;
  checksum: string; // sha256 of the file contents
}

const MIGRATION_FILE = /^(\d{3})_[a-z0-9_]+\.sql$/;

// Arbitrary constant: only one migration runner at a time, across all services.
const MIGRATION_LOCK_ID = 727_001;

export const checksumOf = (sql: string): string => createHash('sha256').update(sql).digest('hex');

/** Validates file names and returns migrations sorted by version. Pure, so it's unit-tested. */
export function parseMigrations(files: { name: string; sql: string }[]): Migration[] {
  const migrations = files.map(({ name, sql }) => {
    const match = MIGRATION_FILE.exec(name);
    if (!match?.[1]) {
      throw new Error(`Invalid migration file name "${name}" (expected NNN_snake_case.sql)`);
    }
    return { version: match[1], name, sql, checksum: checksumOf(sql) };
  });

  migrations.sort((a, b) => a.version.localeCompare(b.version));

  for (let i = 1; i < migrations.length; i++) {
    if (migrations[i]!.version === migrations[i - 1]!.version) {
      throw new Error(`Duplicate migration version ${migrations[i]!.version}`);
    }
  }
  return migrations;
}

export async function loadMigrations(dir: string): Promise<Migration[]> {
  const names = (await readdir(dir)).filter((name) => name.endsWith('.sql'));
  const files = await Promise.all(
    names.map(async (name) => ({ name, sql: await readFile(path.join(dir, name), 'utf8') })),
  );
  return parseMigrations(files);
}

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

/**
 * Applies pending migrations, each in its own transaction.
 * - An advisory lock makes concurrent runners (e.g. several containers
 *   starting together) wait instead of applying the same file twice.
 * - Applied migrations are immutable: if a file's checksum no longer matches
 *   what was recorded, we stop. Fixes go in a new migration, never by editing
 *   history.
 */
export async function runMigrations(
  pool: PgPool,
  migrations: Migration[],
  logger?: Logger,
): Promise<MigrationResult> {
  const client = await pool.connect();
  const result: MigrationResult = { applied: [], skipped: [] };

  try {
    await client.query('SELECT pg_advisory_lock($1)', [MIGRATION_LOCK_ID]);

    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        version     text PRIMARY KEY,
        name        text NOT NULL,
        checksum    text NOT NULL,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )`);

    const { rows } = await client.query<{ version: string; checksum: string }>(
      'SELECT version, checksum FROM public.schema_migrations',
    );
    const applied = new Map(rows.map((row) => [row.version, row.checksum]));

    for (const migration of migrations) {
      const recorded = applied.get(migration.version);
      if (recorded !== undefined) {
        if (recorded !== migration.checksum) {
          throw new Error(
            `Migration ${migration.name} was modified after it was applied. ` +
              'Create a new migration instead of editing an applied one.',
          );
        }
        result.skipped.push(migration.name);
        continue;
      }

      try {
        await client.query('BEGIN');
        await client.query(migration.sql);
        await client.query(
          'INSERT INTO public.schema_migrations (version, name, checksum) VALUES ($1, $2, $3)',
          [migration.version, migration.name, migration.checksum],
        );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw new Error(`Migration ${migration.name} failed: ${(error as Error).message}`, {
          cause: error,
        });
      }

      result.applied.push(migration.name);
      logger?.info({ migration: migration.name }, 'migration applied');
    }

    return result;
  } finally {
    await client.query('SELECT pg_advisory_unlock($1)', [MIGRATION_LOCK_ID]).catch(() => undefined);
    client.release();
  }
}
