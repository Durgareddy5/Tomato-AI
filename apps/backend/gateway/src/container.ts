import { createPgPool, createRedis, writeUsageEvent } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import {
  ProviderRegistry,
  RedisThoughtSignatureStore,
  configuredRealProviders,
} from '@tomato/providers';
import { ConfigSubscriber } from './config/config-subscriber';
import type { GatewayEnv } from './config/env';
import { PgApiKeyRepository } from './modules/auth/api-key.repository';
import { AuthService } from './modules/auth/auth.service';
import type { RoutingHeaderOptions } from './modules/chat/chat.headers';
import type { LedgerFallback } from './billing/billing-session';
import { RedisBudgetStore } from './billing/budget-store';
import { OutputCaps } from './billing/output-caps';
import { PricingStore } from './billing/pricing-store';
import { loadPriceVersions } from './billing/pricing.repository';
import { ChatService } from './modules/chat/chat.service';
import {
  InMemoryHealthStore,
  RedisHealthStore,
  ResilientHealthStore,
} from './resilience/breaker-store';
import { FailoverExecutor } from './resilience/failover';
import { RetryBudget } from './resilience/retry-budget';
import { LatencyStats } from './routing/latency-stats';
import { PolicyStore } from './routing/policy-store';
import { loadRoutingPolicies } from './routing/routing-policy.repository';
import { RedisTracePublisher } from './tracing/trace-publisher';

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

  // Routing and resilience (§6). Breaker state is shared through Redis; if
  // Redis is down each gateway falls back to its own in-memory breakers.
  const policies = new PolicyStore(() => loadRoutingPolicies(pg), logger);
  const pricing = new PricingStore(() => loadPriceVersions(pg), logger);
  const health = new ResilientHealthStore(
    new RedisHealthStore(redis),
    new InMemoryHealthStore(),
    logger,
  );
  const latency = new LatencyStats(redis, () => registry.catalog.list(), logger);
  const executor = new FailoverExecutor({
    health,
    retryBudget: new RetryBudget(),
    modelsOfProvider: (provider) => registry.catalog.list().filter((m) => m.provider === provider),
    recordLatency: (spec, kind, ms) => latency.record(spec, kind, ms),
    rateLimitDefaultWaitMs: env.PROVIDER_RETRY_AFTER_DEFAULT_SECONDS * 1000,
    logger,
  });
  const chatService = new ChatService({
    registry,
    policies,
    health,
    executor,
    latencyP50: (spec, kind) => latency.p50(spec, kind),
    pricing,
    caps: new OutputCaps(
      {
        defaultCap: env.DEFAULT_MAX_OUTPUT_TOKENS,
        byModel: env.DEFAULT_MAX_OUTPUT_TOKENS_BY_MODEL,
      },
      registry.catalog.models,
    ),
  });
  // Rate limits and budgets (§7): atomic Lua scripts in Redis. If Redis is
  // down, the admission middleware falls back (per-process RPM, fail closed
  // for teams with a budget); there is deliberately no in-memory budget store.
  const budgetStore = new RedisBudgetStore(redis);
  // Redis down at settle: the charge goes straight to the ledger (insert-only,
  // after the response, off the hot path), and reconciliation fixes the counters.
  const ledgerFallback: LedgerFallback = (event) => writeUsageEvent(pg, event);
  const routingHeaders: RoutingHeaderOptions = {
    chaosEnabled: env.ENABLE_CHAOS_HEADER,
    // Exactly the list GET /api/eval/providers returns (§16).
    chaosProviders: configuredRealProviders({
      groqApiKey: env.GROQ_API_KEY,
      geminiApiKey: env.GEMINI_API_KEY,
    }),
  };

  const configSubscriber = new ConfigSubscriber(env.REDIS_URL, authService, policies, logger);
  // One trace per chat request, published after the response (§10.3).
  const traces = new RedisTracePublisher(redis, { logger });

  return {
    pg,
    configSubscriber,
    redis,
    registry,
    authService,
    chatService,
    budgetStore,
    ledgerFallback,
    routingHeaders,
    traces,
    /** Loads what must be in memory before the first request. */
    async start() {
      await policies.init();
      await pricing.init(registry.catalog.list(), Date.now());
      latency.start();
      // Subscribe before serving traffic, so no revocation can be missed in between.
      await configSubscriber.start();
    },
    readinessChecks: {
      postgres: async () => {
        await pg.query('SELECT 1');
      },
      redis: async () => {
        await redis.ping();
      },
    },
    async close() {
      latency.stop();
      await configSubscriber.close();
      await registry.close();
      await traces.close(); // sends any buffered traces while Redis is still open
      await Promise.allSettled([pg.end(), redis.quit()]);
    },
  };
}
