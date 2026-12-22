import { parseDecimal } from '@tomato/core';
import { createPgPool } from '@tomato/db';
import { MODEL_CATALOG } from '@tomato/providers';
import { afterAll, describe, expect, it } from 'vitest';
import type { PriceVersion } from '../../apps/backend/gateway/src/billing/pricing-store';
import { loadPriceVersions } from '../../apps/backend/gateway/src/billing/pricing.repository';
import { catalogPriceVersions } from '../../apps/backend/gateway/src/test-support/catalog-prices';
import { hasInfra, integrationEnv } from './infra';

/** Needs `pnpm db:seed` (CI runs it before the tests). */
describe.skipIf(!hasInfra)('gateway price loading (real Postgres)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it',
  });
  afterAll(() => pool.end());

  it('loads the same prices the test helper serves from the catalog (compared by value)', async () => {
    const loaded = await loadPriceVersions(pool);
    const catalogIds = new Set(MODEL_CATALOG.map((m) => `${m.provider}:${m.id}`));
    // "0.170000" from numeric(18,6) and "0.17" in the catalog are the same price:
    // compare exact values, in one order, without the ids.
    const exact = (v: PriceVersion) => ({
      key: `${v.provider}:${v.model}:${v.fromMs ?? '-inf'}`,
      toMs: v.toMs,
      input: parseDecimal(v.price.inputPer1M, 6),
      cached: v.price.cachedInputPer1M === null ? null : parseDecimal(v.price.cachedInputPer1M, 6),
      output: parseDecimal(v.price.outputPer1M, 6),
      rate: parseDecimal(v.price.usdInrRate, 4),
    });
    const sorted = (list: PriceVersion[]) =>
      list.map(exact).sort((a, b) => a.key.localeCompare(b.key));
    const fromDb = loaded.filter((v) => catalogIds.has(`${v.provider}:${v.model}`));
    expect(sorted(fromDb)).toEqual(sorted(catalogPriceVersions(MODEL_CATALOG)));
  });

  it('maps -infinity and the open end to null, and the 2027 change to its UTC epoch ms', async () => {
    const flash = (await loadPriceVersions(pool)).filter((v) => v.model === 'gemini-3.6-flash');
    expect(flash.map((v) => [v.fromMs, v.toMs])).toEqual([
      [null, Date.parse('2027-01-01T00:00:00Z')],
      [Date.parse('2027-01-01T00:00:00Z'), null],
    ]);
    expect(flash[0]!.price).toEqual({
      inputPer1M: '0.750000',
      cachedInputPer1M: '0.075000',
      outputPer1M: '3.750000',
      usdInrRate: '92.3532',
    });
  });
});
