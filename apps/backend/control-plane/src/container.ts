import { createPgPool, createRedis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import { configuredRealProviders } from '@tomato/providers';
import { ConfigPublisher } from './common/events/config-publisher';
import type { ControlPlaneEnv } from './config/env';
import { ApiKeysService } from './modules/api-keys/api-keys.service';
import { TeamsService } from './modules/teams/teams.service';

export function createContainer(env: ControlPlaneEnv, logger: Logger) {
  const pg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'control-plane',
    logger,
  });
  const redis = createRedis({ url: env.REDIS_URL, name: 'control-plane', logger });
  const publisher = new ConfigPublisher(redis, logger);
  const apiKeys = new ApiKeysService(pg, env.KEY_HASH_PEPPER, publisher);
  const teams = new TeamsService(pg, apiKeys, publisher);

  return {
    pg,
    redis,
    apiKeys,
    teams,
    providers: configuredRealProviders({
      groqApiKey: env.GROQ_API_KEY,
      geminiApiKey: env.GEMINI_API_KEY,
    }),
    readinessChecks: {
      postgres: () => pg.query('SELECT 1'),
      redis: () => redis.ping(),
    },
    async close() {
      await Promise.allSettled([pg.end(), redis.quit()]);
    },
  };
}
