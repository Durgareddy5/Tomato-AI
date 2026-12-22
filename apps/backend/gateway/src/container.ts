import { createPgPool, createRedis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import { ProviderRegistry, RedisThoughtSignatureStore } from '@tomato/providers';
import { ConfigSubscriber } from './config/config-subscriber';
import type { GatewayEnv } from './config/env';
import { PgApiKeyRepository } from './modules/auth/api-key.repository';
import { AuthService } from './modules/auth/auth.service';
import { ChatService } from './modules/chat/chat.service';

/** Wires real dependencies from env. The one place that knows concrete classes. */
export function createContainer(env: GatewayEnv, logger: Logger) {
  const pg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'gateway',
    max: 5, // gateway touches Postgres only on auth cache misses
    logger,
  });
  const redis = createRedis({ url: env.REDIS_URL, name: 'gateway', failFast: true, logger });

  const registry = new ProviderRegistry({
    groqApiKey: env.GROQ_API_KEY,
    geminiApiKey: env.GEMINI_API_KEY,
    mockBaseUrl: env.ENABLE_MOCK_PROVIDER ? env.MOCK_LLM_URL : undefined,
    signatureStore: new RedisThoughtSignatureStore(redis),
    logger,
  });

  const authService = new AuthService(new PgApiKeyRepository(pg), { pepper: env.KEY_HASH_PEPPER });
  const configSubscriber = new ConfigSubscriber(env.REDIS_URL, authService, logger);

  return {
    pg,
    configSubscriber,
    redis,
    registry,
    authService,
    chatService: new ChatService(registry, env.DEFAULT_MODEL),
    readinessChecks: {
      postgres: async () => {
        await pg.query('SELECT 1');
      },
      redis: async () => {
        await redis.ping();
      },
    },
    async close() {
      await configSubscriber.close();
      await registry.close();
      await Promise.allSettled([pg.end(), redis.quit()]);
    },
  };
}
