import { createPgPool, createRedis, writeUsageEvent } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import {
  GeminiEmbedder,
  ProviderRegistry,
  RedisThoughtSignatureStore,
  configuredRealProviders,
} from '@tomato/providers';
import { RedisPgCacheStore } from './cache/cache-store';
import { EmbeddingService } from './cache/embedding-service';
import { SemanticCache } from './cache/semantic-cache';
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
import { Guardrails } from './guardrails/guardrails';
import { PiiGuard } from './guardrails/pii/pii-guard';
import { PiiCipher } from './pii-vault/pii-cipher';
import { PiiVault, RedisPiiVaultBackend } from './pii-vault/pii-vault';
import { loadLabeledPrompts } from './prompts/prompt.repository';
import { PromptStore } from './prompts/prompt-store';
import { ShadowDispatcher } from './shadow/shadow-dispatcher';
import { PreviewSampler } from './tracing/preview-sampler';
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
  // The semantic cache's own pool (§9): its reads are bounded by
  // CACHE_READ_TIMEOUT_MS and must never queue behind, or starve, auth lookups.
  const cachePg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'gateway-cache',
    max: 10,
    statementTimeoutMs: 2_000,
    logger,
  });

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
  // Registry prompts (§11.1): every label in memory, reloaded on prompt.updated.
  const prompts = new PromptStore(() => loadLabeledPrompts(pg), logger);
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

  // Guardrails (§8). The vault shares the fail-fast connection: if Redis is
  // down, a write fails within the command timeout and the request is masked.
  const cipher = PiiCipher.fromBase64(env.PII_VAULT_KEY);
  const piiGuard = new PiiGuard(
    new PiiVault(new RedisPiiVaultBackend(redis), cipher),
    cipher,
    logger,
  );
  // Embeddings (Gemini) for the cache and the topic check; off without a key.
  const embedder = env.GEMINI_API_KEY
    ? new GeminiEmbedder({ apiKey: env.GEMINI_API_KEY })
    : undefined;
  const embeddings = new EmbeddingService({
    embedder,
    redis,
    pricing,
    timeoutMs: env.EMBEDDING_TIMEOUT_MS,
    logger,
  });
  const guardrails = new Guardrails(piiGuard, { topicThreshold: env.TOPIC_SIMILARITY_THRESHOLD });
  const cache = new SemanticCache({
    store: new RedisPgCacheStore(redis, cachePg),
    logger,
    readTimeoutMs: env.CACHE_READ_TIMEOUT_MS,
  });
  const previewSampler = new PreviewSampler({
    p95: (model, kind) => latency.p95(model, kind),
    rate: env.TRACE_PREVIEW_SAMPLE_RATE,
  });

  const configSubscriber = new ConfigSubscriber(
    env.REDIS_URL,
    authService,
    policies,
    logger,
    prompts,
  );
  // Shadow traffic (§11.3): off unless enabled; then each policy decides.
  const shadow = env.ENABLE_SHADOW_TRAFFIC
    ? new ShadowDispatcher({
        registry,
        pricing,
        db: pg,
        logger,
        maxConcurrency: env.SHADOW_MAX_CONCURRENCY,
        maxQueue: env.SHADOW_MAX_QUEUE,
        perMinute: env.SHADOW_PER_MINUTE,
        timeoutMs: env.SHADOW_TIMEOUT_MS,
        maxOutputTokens: env.SHADOW_MAX_OUTPUT_TOKENS,
      })
    : undefined;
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
    guardrails,
    piiGuard,
    previewSampler,
    cache,
    embeddings,
    prompts,
    shadow,
    /** Loads what must be in memory before the first request. */
    async start() {
      await policies.init();
      // The embedding model is charged too, so it needs a price like the chat models.
      await pricing.init(
        [...registry.catalog.list(), ...(embedder ? [embedder.model] : [])],
        Date.now(),
      );
      await prompts.init();
      prompts.start();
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
      prompts.stop();
      await configSubscriber.close();
      await shadow?.close(); // lets running shadow calls finish while the providers are open
      await registry.close();
      await traces.close(); // sends any buffered traces while Redis is still open
      await embedder?.close();
      await Promise.allSettled([pg.end(), cachePg.end(), redis.quit()]);
    },
  };
}
