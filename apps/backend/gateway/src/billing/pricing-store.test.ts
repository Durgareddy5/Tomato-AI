import { MODEL_CATALOG, type ModelSpec } from '@tomato/providers';
import { describe, expect, it } from 'vitest';
import { catalogPriceVersions } from '../test-support/catalog-prices';
import { PricingStore } from './pricing-store';

const spec = (id: string): ModelSpec => MODEL_CATALOG.find((m) => m.id === id)!;
const flash = spec('gemini-3.6-flash');
const CHANGE = Date.parse('2027-01-01T00:00:00Z');

const store = async (versions = catalogPriceVersions(MODEL_CATALOG)) => {
  const s = new PricingStore(async () => versions);
  await s.init(MODEL_CATALOG, Date.parse('2026-12-22T00:00:00Z'));
  return s;
};

describe('PricingStore', () => {
  it('serves the version in force: the dated change applies at its exact moment', async () => {
    const s = await store();
    expect(s.priceAt(flash, CHANGE - 1).price.outputPer1M).toBe('3.75');
    expect(s.priceAt(flash, CHANGE).price.outputPer1M).toBe('7.50');
    expect(s.priceAt(flash, CHANGE).id).not.toBe(s.priceAt(flash, CHANGE - 1).id);
  });

  it('refuses to start when a routable model has no price in force', async () => {
    const versions = catalogPriceVersions(MODEL_CATALOG).filter((v) => v.model !== 'mock-fast');
    await expect(store(versions)).rejects.toThrow(/No price in force for mock-fast.*db:seed/);
  });

  it('refuses to start when the only price has been closed', async () => {
    const versions = catalogPriceVersions(MODEL_CATALOG).map((v) =>
      v.model === 'mock-fast' ? { ...v, toMs: Date.parse('2026-01-01T00:00:00Z') } : v,
    );
    await expect(store(versions)).rejects.toThrow(/mock-fast/);
  });

  it('keys prices by provider and model, not by model alone', async () => {
    const s = await store();
    const sameIdOtherProvider = { ...flash, provider: 'groq' as const };
    expect(() => s.priceAt(sameIdOtherProvider, CHANGE)).toThrow(/groq\/gemini-3.6-flash/);
  });
});
