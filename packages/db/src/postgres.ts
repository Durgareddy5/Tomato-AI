import pg from 'pg';
import type { Logger } from '@tomato/observability';

export type PgPool = pg.Pool;
export type PgClient = pg.PoolClient;
/** Anything that can run a query: the pool, or a client inside a transaction. */
export type Queryable = pg.Pool | pg.PoolClient;

export interface CreatePgPoolOptions {
  connectionString: string;
  /** Shown in pg_stat_activity, which makes it easy to see which service holds connections. */
  applicationName: string;
  max?: number;
  /** Server-side cap per statement, so a bad query can't hold a connection forever. */
  statementTimeoutMs?: number;
  logger?: Logger;
}

// Return Postgres `numeric` (OID 1700) as a string instead of a JS float.
// Money is stored as numeric(14,6); converting it to a float would lose precision
// (docs/ARCHITECTURE.md §13.8). Code that needs arithmetic uses a decimal library.
pg.types.setTypeParser(1700, (value) => value);

export function createPgPool(options: CreatePgPoolOptions): PgPool {
  const pool = new pg.Pool({
    connectionString: options.connectionString,
    application_name: options.applicationName,
    max: options.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    statement_timeout: options.statementTimeoutMs ?? 10_000,
  });

  // An idle client can error (e.g. Postgres restarted). Without this listener
  // Node would treat it as an unhandled 'error' event and crash the process.
  pool.on('error', (error) => {
    options.logger?.error({ err: error }, 'postgres idle client error');
  });

  return pool;
}

/** Runs `fn` inside a transaction: COMMIT on success, ROLLBACK on any error. */
export async function withTransaction<T>(
  pool: PgPool,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}
