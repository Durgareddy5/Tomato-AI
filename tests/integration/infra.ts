/** Shared guard for tests that need real Postgres and Redis. */
export const integrationEnv = {
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL,
};

export const hasInfra = Boolean(integrationEnv.databaseUrl && integrationEnv.redisUrl);

if (!hasInfra && process.env.REQUIRE_INTEGRATION === '1') {
  throw new Error('REQUIRE_INTEGRATION=1 but DATABASE_URL / REDIS_URL are not set');
}

/**
 * Takes the three partitioned trace tables for a test that creates or drops
 * partitions, inside its open transaction; held until it ends.
 *
 * Other test files read these tables at the same time, and partition DDL
 * locks a parent exclusively: holding one parent while waiting for another
 * can close a cycle with a reader that took them in the other order, and
 * Postgres then aborts one of the two (40P01). With NOWAIT this transaction
 * never waits while holding a lock, so it can never be part of a deadlock:
 * when a table is busy it releases everything (back to the savepoint) and
 * tries again a moment later. A test that calls it may wait for those
 * reads, so give it a longer timeout (DDL_TEST_TIMEOUT_MS).
 */
export const DDL_TEST_TIMEOUT_MS = 20_000;

export async function lockTraceTables(
  c: { query: (sql: string) => Promise<unknown> },
  attempts = 500, // about 10 s at most: other files' reads are short
): Promise<void> {
  for (let i = 1; ; i++) {
    await c.query('SAVEPOINT lock_trace_tables');
    try {
      await c.query(
        'LOCK TABLE ONLY obs.traces, obs.trace_attempts, obs.trace_spans IN ACCESS EXCLUSIVE MODE NOWAIT',
      );
      await c.query('RELEASE SAVEPOINT lock_trace_tables');
      return;
    } catch (error) {
      await c.query('ROLLBACK TO SAVEPOINT lock_trace_tables');
      if ((error as { code?: string }).code !== '55P03' || i >= attempts) throw error;
      await new Promise((r) => setTimeout(r, 10 + Math.random() * 20));
    }
  }
}
