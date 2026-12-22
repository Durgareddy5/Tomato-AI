import type { ModelSpec } from '@tomato/providers';
import { PricingStore, type PriceVersion } from '../billing/pricing-store';
import { namedTestUuid } from './test-ids';

/** The rate the seed uses (RBI reference rate, 2026-12-21). */
export const TEST_USD_INR_RATE = '92.3532';

/**
 * The catalog's prices as the seed would store them, for tests without
 * Postgres: one version per catalog entry, each closed by the next one's
 * date (00:00 UTC), like pricing.seed.ts does. Ids are stable UUIDs, like
 * the real ones: see testPriceId.
 */
/** A chat model, or the embedding model: anything with catalog prices. */
type PricedModel = Pick<ModelSpec, 'provider' | 'id' | 'pricing'>;

export function catalogPriceVersions(models: readonly PricedModel[]): PriceVersion[] {
  return models.flatMap((m) => {
    const starts = m.pricing.prices.map((p) =>
      p.effectiveFrom === null ? null : Date.parse(`${p.effectiveFrom}T00:00:00Z`),
    );
    return m.pricing.prices.map((p, i) => ({
      id: testPriceId(m.provider, m.id, i),
      provider: m.provider,
      model: m.id,
      fromMs: starts[i] ?? null,
      toMs: starts[i + 1] ?? null,
      price: {
        inputPer1M: p.inputPer1M,
        cachedInputPer1M: p.cachedInputPer1M,
        outputPer1M: p.outputPer1M,
        usdInrRate: TEST_USD_INR_RATE,
      },
    }));
  });
}

/** The id of a model's i-th catalog price version in these tests. */
export const testPriceId = (provider: string, model: string, i: number) =>
  namedTestUuid(`price:${provider}:${model}:${i}`);

/** model id -> USD per 1M tokens, replacing the catalog price (e.g. to give a mock model a cost). */
export type PriceOverrides = Record<string, { inputPer1M: string; outputPer1M: string }>;

export async function catalogPricingStore(
  models: readonly PricedModel[],
  overrides: PriceOverrides = {},
): Promise<PricingStore> {
  const versions = catalogPriceVersions(models).map((v) => {
    const o = overrides[v.model];
    return o ? { ...v, price: { ...v.price, ...o, cachedInputPer1M: null } } : v;
  });
  const store = new PricingStore(async () => versions);
  await store.init(models, Date.now());
  return store;
}
