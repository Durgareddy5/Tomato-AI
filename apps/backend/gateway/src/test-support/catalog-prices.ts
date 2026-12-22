import type { ModelSpec } from '@tomato/providers';
import { PricingStore, type PriceVersion } from '../billing/pricing-store';

/** The rate the seed uses (RBI reference rate, 2026-12-21). */
export const TEST_USD_INR_RATE = '92.3532';

/**
 * The catalog's prices as the seed would store them, for tests without
 * Postgres: one version per catalog entry, each closed by the next one's
 * date (00:00 UTC), like pricing.seed.ts does.
 */
export function catalogPriceVersions(models: readonly ModelSpec[]): PriceVersion[] {
  return models.flatMap((m) => {
    const starts = m.pricing.prices.map((p) =>
      p.effectiveFrom === null ? null : Date.parse(`${p.effectiveFrom}T00:00:00Z`),
    );
    return m.pricing.prices.map((p, i) => ({
      id: `test-price:${m.provider}:${m.id}:${i}`,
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

export async function catalogPricingStore(models: readonly ModelSpec[]): Promise<PricingStore> {
  const store = new PricingStore(async () => catalogPriceVersions(models));
  await store.init(models, Date.now());
  return store;
}
