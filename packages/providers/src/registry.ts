import type { Logger } from '@tomato/observability';
import { GeminiAdapter, GroqAdapter, MockAdapter } from './adapters/adapters';
import { MODEL_CATALOG, ModelCatalog } from './catalog';
import type { ProviderAdapter } from './http/openai-compatible';
import type { ThoughtSignatureStore } from './signatures/thought-signatures';
import type { ProviderName } from './types';

export interface ProviderRegistryOptions {
  groqApiKey?: string | undefined;
  geminiApiKey?: string | undefined;
  /** Base URL of the mock-llm service; set only when the mock is enabled. */
  mockBaseUrl?: string | undefined;
  signatureStore: ThoughtSignatureStore;
  logger?: Logger;
}

/**
 * Builds one adapter per configured provider. A provider without a key is
 * simply not registered, and its models disappear from the catalog, so the
 * gateway never routes to something it cannot call.
 */
export class ProviderRegistry {
  readonly catalog: ModelCatalog;
  private readonly adapters = new Map<ProviderName, ProviderAdapter>();

  constructor(options: ProviderRegistryOptions) {
    const logger = options.logger ? { logger: options.logger } : {};
    if (options.groqApiKey) {
      this.adapters.set('groq', new GroqAdapter({ apiKey: options.groqApiKey, ...logger }));
    }
    if (options.geminiApiKey) {
      this.adapters.set(
        'gemini',
        new GeminiAdapter({
          apiKey: options.geminiApiKey,
          signatureStore: options.signatureStore,
          ...logger,
        }),
      );
    }
    if (options.mockBaseUrl) {
      this.adapters.set('mock', new MockAdapter({ baseUrl: options.mockBaseUrl, ...logger }));
    }
    this.catalog = new ModelCatalog(MODEL_CATALOG, new Set(this.adapters.keys()));
  }

  get(name: ProviderName): ProviderAdapter | undefined {
    return this.adapters.get(name);
  }

  /** Names of providers with a registered adapter, e.g. for GET /api/eval/providers. */
  names(): ProviderName[] {
    return [...this.adapters.keys()];
  }

  async close(): Promise<void> {
    await Promise.all([...this.adapters.values()].map((a) => a.close()));
  }
}
