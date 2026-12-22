import {
  DEFAULT_GUARDRAILS,
  DEFAULT_TEAM_CACHE,
  generateApiKey,
  hashApiKey,
  type UsageEvent,
} from '@tomato/core';
import { createLogger, type Logger } from '@tomato/observability';
import {
  GEMINI_EMBEDDING_MODEL,
  InMemoryThoughtSignatureStore,
  ProviderRegistry,
  createMockLlmServer,
} from '@tomato/providers';
import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { createApp } from '../app';
import { MemoryCacheStore } from '../cache/cache-store';
import { EmbeddingService } from '../cache/embedding-service';
import { SemanticCache } from '../cache/semantic-cache';
import type { FakeEmbedder } from './fake-embedder';
import { Guardrails } from '../guardrails/guardrails';
import { PiiGuard } from '../guardrails/pii/pii-guard';
import { PiiCipher } from '../pii-vault/pii-cipher';
import { MemoryPiiVaultBackend, PiiVault } from '../pii-vault/pii-vault';
import { KEEP_ALL_PREVIEWS, type PreviewSampler } from '../tracing/preview-sampler';
import { NO_BUDGETS } from '../billing/budget-limits';
import { InMemoryBudgetStore } from '../billing/budget-store.memory';
import { OutputCaps } from '../billing/output-caps';
import { catalogPricingStore, type PriceOverrides } from './catalog-prices';
import { SwitchableBudgetStore } from './switchable-budget-store';
import { namedTestUuid, testUuid } from './test-ids';
import type { ApiKeyRepository } from '../modules/auth/api-key.repository';
import { AuthService } from '../modules/auth/auth.service';
import type { ApiKeyRecord } from '../modules/auth/auth.model';
import type { RoutingHeaderOptions } from '../modules/chat/chat.headers';
import { ChatService } from '../modules/chat/chat.service';
import { InMemoryHealthStore, type HealthStore } from '../resilience/breaker-store';
import { FailoverExecutor } from '../resilience/failover';
import { RetryBudget } from '../resilience/retry-budget';
import { PromptStore, type LabeledPrompt } from '../prompts/prompt-store';
import { PolicyStore } from '../routing/policy-store';
import type { RoutingPolicy } from '../routing/routing-policy.model';
import { CollectingTraceSink } from '../tracing/trace-publisher';

export const PEPPER = 'test-pepper-test-pepper-test-pepper';
/** The default team of test keys (a UUID, like real team ids). */
export const TEST_TEAM_ID = namedTestUuid('team:checkout');

/** A fixed, test-only vault key (never used outside tests). */
export const TEST_PII_CIPHER = new PiiCipher(Buffer.alloc(32, 0x5a));

/** Guardrails over an in-memory vault; `vault.failing = true` makes it fail like Redis down. */
export function createTestGuardrails(logger: Logger) {
  const vault = new MemoryPiiVaultBackend();
  const piiGuard = new PiiGuard(new PiiVault(vault, TEST_PII_CIPHER), TEST_PII_CIPHER, logger);
  return { vault, piiGuard, guardrails: new Guardrails(piiGuard) };
}

export class InMemoryApiKeyRepository implements ApiKeyRepository {
  readonly records = new Map<string, ApiKeyRecord>();
  calls = 0;

  add(record: Partial<ApiKeyRecord> = {}): string {
    const { key, prefix } = generateApiKey();
    this.records.set(hashApiKey(key, PEPPER), {
      // Unique per key, like real keys: each has its own RPM window.
      keyId: testUuid(),
      keyPrefix: prefix,
      keyStatus: 'active',
      teamId: TEST_TEAM_ID,
      teamName: 'checkout',
      teamStatus: 'active',
      rpm: 60,
      budgets: NO_BUDGETS,
      guardrails: DEFAULT_GUARDRAILS,
      cache: DEFAULT_TEAM_CACHE,
      ...record,
    });
    return key;
  }

  async findByHash(hash: string) {
    this.calls++;
    return this.records.get(hash);
  }
}

/** Platform default for tests: only mock models exist here. */
export const MOCK_PLATFORM_POLICY: RoutingPolicy = {
  id: 'test-platform',
  teamId: null,
  route: null,
  strategy: 'cheapest',
  timeoutMs: 10_000,
  updatedAt: '2026-12-22T00:00:00.000Z',
  entries: [
    { position: 0, provider: 'mock', model: 'mock-fast', role: 'primary', weight: 100 },
    { position: 1, provider: 'mock', model: 'mock-quality', role: 'fallback', weight: 100 },
  ],
};

/**
 * The routing half of the gateway for tests: in-memory policies, breakers
 * and retry budget around a real ChatService. Breakers and budget are
 * swappable, so each test can start healthy (one test's failures must not
 * open a breaker for the next).
 */
export async function createTestRouting(
  registry: ProviderRegistry,
  policyList: RoutingPolicy[] = [MOCK_PLATFORM_POLICY],
  logger?: Logger,
  priceOverrides: PriceOverrides = {},
) {
  const policies = new PolicyStore(async () => policyList);
  await policies.init();
  let breakers = new InMemoryHealthStore();
  let budget = new RetryBudget();
  const health: HealthStore = {
    snapshot: (keys) => breakers.snapshot(keys),
    record: (key, ok) => breakers.record(key, ok),
    forceOpen: (keys) => breakers.forceOpen(keys),
    tryAcquireProbe: (key, ttl) => breakers.tryAcquireProbe(key, ttl),
    setCooldown: (key, ms) => breakers.setCooldown(key, ms),
  };
  const latencySamples: Array<{ model: string; kind: string; ms: number }> = [];
  const executor = new FailoverExecutor({
    health,
    retryBudget: {
      recordRequest: (provider) => budget.recordRequest(provider),
      tryRetry: (provider) => budget.tryRetry(provider),
    },
    modelsOfProvider: (provider) => registry.catalog.list().filter((m) => m.provider === provider),
    recordLatency: (spec, kind, ms) => latencySamples.push({ model: spec.id, kind, ms }),
    ...(logger && { logger }),
  });
  // The embedding model is priced too: embeddings are charged (§7.3).
  const pricing = await catalogPricingStore(
    [...registry.catalog.list(), GEMINI_EMBEDDING_MODEL],
    priceOverrides,
  );
  const chatService = new ChatService({
    registry,
    policies,
    health,
    executor,
    latencyP50: () => undefined,
    pricing,
    caps: new OutputCaps({ defaultCap: 4096, byModel: {} }, registry.catalog.models),
  });
  const budgetStore = new InMemoryBudgetStore();
  // Chaos may target the mock provider here: the only provider tests have.
  const routingHeaders: RoutingHeaderOptions = { chaosEnabled: true, chaosProviders: ['mock'] };
  return {
    policies,
    pricing,
    chatService,
    budgetStore,
    routingHeaders,
    health,
    latencySamples,
    resetResilience() {
      breakers = new InMemoryHealthStore();
      budget = new RetryBudget();
      latencySamples.length = 0;
    },
  };
}

/** A real gateway (Express + real HTTP) in front of the real mock LLM. */
export async function startTestGateway(
  options: {
    policies?: RoutingPolicy[];
    priceOverrides?: PriceOverrides;
    gatewayReplicas?: number;
    /** Default: every trace keeps its previews, so tests can see them. */
    previewSampler?: PreviewSampler;
    /** Embeddings (topic check, semantic cache layer) from this fake; none = off. */
    embedder?: FakeEmbedder;
    embeddingTimeoutMs?: number;
    /** The semantic cache over an in-memory store; none = no cache. */
    cache?: { readTimeoutMs?: number };
    /** Registry prompt labels; `promptLabels` can be changed, then `prompts.reload()`. */
    prompts?: LabeledPrompt[];
  } = {},
) {
  const mock = createMockLlmServer({ firstTokenMs: 5, tokenDelayMs: 1, tokens: 12 });
  const mockUrl = await mock.listen();

  const logs: Array<Record<string, unknown>> = [];
  const destination = new Writable({
    write(chunk, _enc, cb) {
      for (const line of String(chunk).split('\n')) if (line) logs.push(JSON.parse(line));
      cb();
    },
  });
  const logger = createLogger({ service: 'gateway-test', level: 'info', destination });

  const keys = new InMemoryApiKeyRepository();
  const registry = new ProviderRegistry({
    mockBaseUrl: mockUrl,
    signatureStore: new InMemoryThoughtSignatureStore(),
  });
  const routing = await createTestRouting(
    registry,
    options.policies,
    logger,
    options.priceOverrides,
  );
  // `budgetSwitch.down = true` makes the store fail like Redis does when it is down.
  const budgetSwitch = new SwitchableBudgetStore(routing.budgetStore);
  // Stands in for the Postgres ledger when Redis is "down" at settle.
  const ledgerDirect = {
    events: [] as UsageEvent[],
    /** Set to make the fallback fail too (Postgres down as well). */
    failWith: undefined as Error | undefined,
  };
  const traces = new CollectingTraceSink();
  const guard = createTestGuardrails(logger);
  const embeddings = options.embedder
    ? new EmbeddingService({
        embedder: options.embedder,
        redis: undefined,
        pricing: routing.pricing,
        timeoutMs: options.embeddingTimeoutMs ?? 1_000,
        logger,
      })
    : undefined;
  const cacheStore = new MemoryCacheStore();
  const cache = options.cache
    ? new SemanticCache({
        store: cacheStore,
        logger,
        readTimeoutMs: options.cache.readTimeoutMs ?? 250,
      })
    : undefined;
  const promptLabels = options.prompts ?? [];
  const prompts = new PromptStore(async () => promptLabels);
  await prompts.init();
  const app = createApp({
    prompts,
    guardrails: guard.guardrails,
    piiGuard: guard.piiGuard,
    previewSampler: options.previewSampler ?? KEEP_ALL_PREVIEWS,
    logger,
    traces,
    authService: new AuthService(keys, { pepper: PEPPER }),
    chatService: routing.chatService,
    budgetStore: budgetSwitch,
    ...(options.gatewayReplicas && { gatewayReplicas: options.gatewayReplicas }),
    ledgerFallback: async (event) => {
      if (ledgerDirect.failWith) throw ledgerDirect.failWith;
      ledgerDirect.events.push(event);
    },
    routingHeaders: routing.routingHeaders,
    ...(cache && { cache }),
    ...(embeddings && { embeddings }),
    registry,
    readinessChecks: { fake: async () => {} },
  });
  const server: Server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    mock,
    keys,
    logs,
    /** The store itself (bypasses budgetSwitch: tests can read counters while "down"). */
    budgetStore: routing.budgetStore,
    budgetSwitch,
    ledgerDirect,
    /** The in-memory PII vault (entries, and `failing` to simulate Redis down). */
    piiVault: guard.vault,
    health: routing.health,
    /** The cache's entries (when `cache` is on); `failing` simulates Redis/Postgres down. */
    cacheStore,
    embeddings,
    prompts,
    promptLabels,
    latencySamples: routing.latencySamples,
    resetResilience: routing.resetResilience,
    /**
     * Waits for the finalizer line of a request. It runs after the response,
     * and after the budget settle (whose first estimate loads the tokenizer).
     */
    traces: traces.events,
    /** Waits for a request's trace: it is published after the response and the settle. */
    async traceOf(requestId: string) {
      for (let i = 0; i < 200; i++) {
        const event = traces.events.find((e) => e.requestId === requestId);
        if (event) return event;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no trace for ${requestId}`);
    },
    async finalLog(requestId: string) {
      for (let i = 0; i < 200; i++) {
        const line = logs.find((l) => l.requestId === requestId && l.msg === 'request completed');
        if (line) return line;
        await new Promise((r) => setTimeout(r, 10));
      }
      throw new Error(`no final log for ${requestId}`);
    },
    async close() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await registry.close();
      await mock.close();
    },
  };
}
