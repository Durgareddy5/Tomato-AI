import type { PriceInput } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { ModelSpec } from '@tomato/providers';

/**
 * Prices in memory (§5.2, §7.3): the rows of platform.provider_pricing,
 * loaded once at startup. Billing and the router's `cheapest` strategy both
 * read prices here, so they can never disagree.
 *
 * Every version is kept, so a dated price change (e.g. Gemini 3.6 Flash on
 * 2027-01-01) takes effect at its moment without a reload. New versions
 * arrive only through `pnpm db:seed`, run before gateways are (re)started on
 * deploy.
 */

export interface PriceVersion {
  /** platform.provider_pricing.id: recorded on every ledger row. */
  id: string;
  provider: string;
  model: string;
  /** null = -infinity (in force since before we checked). */
  fromMs: number | null;
  /** null = still open. */
  toMs: number | null;
  price: PriceInput;
}

export type PriceLoader = () => Promise<PriceVersion[]>;

/** A chat model or the embedding model: prices are looked up by provider and id. */
export type PricedSpec = Pick<ModelSpec, 'provider' | 'id'>;

export class PricingStore {
  private byModel = new Map<string, PriceVersion[]>();

  constructor(
    private readonly load: PriceLoader,
    private readonly logger?: Logger,
  ) {}

  /**
   * Loads every version and fails startup if a routable model has no price
   * in force: serving it would make a charge impossible to compute.
   */
  async init(models: readonly PricedSpec[], nowMs: number): Promise<void> {
    const next = new Map<string, PriceVersion[]>();
    for (const v of await this.load()) {
      const key = `${v.provider}:${v.model}`;
      next.set(key, [...(next.get(key) ?? []), v]);
    }
    this.byModel = next;
    const missing = models.filter((m) => !this.find(m, nowMs)).map((m) => m.id);
    if (missing.length > 0) {
      throw new Error(
        `No price in force for ${missing.join(', ')}: run \`pnpm db:seed\` (platform.provider_pricing).`,
      );
    }
    this.logger?.info({ versions: [...next.values()].flat().length }, 'prices loaded');
  }

  /** The version in force at `atMs`: fromMs <= at < toMs. */
  priceAt(spec: PricedSpec, atMs: number): PriceVersion {
    const version = this.find(spec, atMs);
    if (!version) throw new Error(`No price in force for ${spec.provider}/${spec.id}`);
    return version;
  }

  private find(spec: PricedSpec, atMs: number): PriceVersion | undefined {
    return this.byModel
      .get(`${spec.provider}:${spec.id}`)
      ?.find((v) => (v.fromMs === null || v.fromMs <= atMs) && (v.toMs === null || atMs < v.toMs));
  }
}
