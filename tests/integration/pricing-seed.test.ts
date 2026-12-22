import { createPgPool, type PgClient } from '@tomato/db';
import { MODEL_CATALOG, type ModelSpec } from '@tomato/providers';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { RBI_USD_INR_2026_12_21 } from '../../apps/backend/control-plane/src/modules/pricing/fx';
import { pricingRepository } from '../../apps/backend/control-plane/src/modules/pricing/pricing.repository';
import { seedPricingFromCatalog } from '../../apps/backend/control-plane/src/modules/pricing/pricing.seed';
import { hasInfra, integrationEnv } from './infra';

/** Rolled back after each test: price rows can never be deleted. */
describe.skipIf(!hasInfra)('pricing seed from the catalog (real Postgres)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it',
  });
  afterAll(() => pool.end());

  async function inRollback(fn: (c: PgClient) => Promise<void>) {
    const c = await pool.connect();
    try {
      await c.query('BEGIN');
      await fn(c);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  }

  const base = MODEL_CATALOG.find((m) => m.id === 'mock-fast')!;
  const model = (prices: ModelSpec['pricing']['prices']): ModelSpec => ({
    ...base,
    provider: 'mock',
    id: `seed-test-${randomUUID()}`,
    pricing: { ...base.pricing, prices },
  });
  const p = (effectiveFrom: string | null, input: string, output: string) => ({
    effectiveFrom,
    inputPer1M: input,
    cachedInputPer1M: null,
    outputPer1M: output,
  });
  const rowsOf = async (c: PgClient, id: string) =>
    (await pricingRepository.listAll(c)).filter((r) => r.model === id);

  // Works on an empty table and on one `pnpm db:seed` already filled (CI seeds before tests).
  it('seeds the real catalog, including the dated Gemini 3.6 Flash price change; a second run changes nothing', async () => {
    await inRollback(async (c) => {
      const first = await seedPricingFromCatalog(c, MODEL_CATALOG, RBI_USD_INR_2026_12_21);
      const versions = MODEL_CATALOG.reduce((n, m) => n + m.pricing.prices.length, 0);
      expect(first.closed).toEqual([]);
      expect(first.inserted.length + first.unchanged).toBe(versions);
      for (const m of MODEL_CATALOG) {
        expect(await rowsOf(c, m.id), m.id).toHaveLength(m.pricing.prices.length);
      }
      const flash = await rowsOf(c, 'gemini-3.6-flash');
      expect(
        flash.map((r) => [
          r.effectiveFrom,
          r.effectiveTo,
          r.inputPer1M,
          r.outputPer1M,
          r.usdInrRate,
        ]),
      ).toEqual([
        ['-infinity', '2027-01-01T00:00:00Z', '0.750000', '3.750000', '92.3532'],
        ['2027-01-01T00:00:00Z', null, '1.500000', '7.500000', '92.3532'],
      ]);
      const second = await seedPricingFromCatalog(c, MODEL_CATALOG, RBI_USD_INR_2026_12_21);
      expect(second).toEqual({ inserted: [], closed: [], unchanged: versions });
    });
  });

  it('a new catalog version closes the open one and keeps the old rate on the old row', async () => {
    await inRollback(async (c) => {
      const v1 = model([p(null, '0.1', '0.2')]);
      await seedPricingFromCatalog(c, [v1], RBI_USD_INR_2026_12_21);
      const v2 = {
        ...v1,
        pricing: { ...v1.pricing, prices: [...v1.pricing.prices, p('2027-03-01', '0.3', '0.4')] },
      };
      const report = await seedPricingFromCatalog(c, [v2], {
        rate: '95',
        date: '2027-02-28',
        source: 'RBI',
      });
      expect(report.closed).toHaveLength(1);
      expect(
        (await rowsOf(c, v1.id)).map((r) => [r.effectiveFrom, r.effectiveTo, r.usdInrRate]),
      ).toEqual([
        ['-infinity', '2027-03-01T00:00:00Z', '92.3532'],
        ['2027-03-01T00:00:00Z', null, '95.0000'],
      ]);
    });
  });

  it('refuses to silently change the price of a stored version', async () => {
    await inRollback(async (c) => {
      const v1 = model([p(null, '0.1', '0.2')]);
      await seedPricingFromCatalog(c, [v1], RBI_USD_INR_2026_12_21);
      const edited = { ...v1, pricing: { ...v1.pricing, prices: [p(null, '0.1', '0.25')] } };
      await expect(seedPricingFromCatalog(c, [edited], RBI_USD_INR_2026_12_21)).rejects.toThrow(
        /never edited: add a new version/,
      );
    });
  });

  it('treats 0.17 and 0.170000 as the same price', async () => {
    await inRollback(async (c) => {
      const v1 = model([p(null, '0.17', '0.36')]);
      await seedPricingFromCatalog(c, [v1], RBI_USD_INR_2026_12_21);
      const again = await seedPricingFromCatalog(c, [v1], RBI_USD_INR_2026_12_21);
      expect(again.unchanged).toBe(1);
    });
  });
});
