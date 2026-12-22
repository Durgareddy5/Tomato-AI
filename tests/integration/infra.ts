/** Shared guard for tests that need real Postgres and Redis. */
export const integrationEnv = {
  databaseUrl: process.env.DATABASE_URL,
  redisUrl: process.env.REDIS_URL,
};

export const hasInfra = Boolean(integrationEnv.databaseUrl && integrationEnv.redisUrl);

if (!hasInfra && process.env.REQUIRE_INTEGRATION === '1') {
  throw new Error('REQUIRE_INTEGRATION=1 but DATABASE_URL / REDIS_URL are not set');
}
