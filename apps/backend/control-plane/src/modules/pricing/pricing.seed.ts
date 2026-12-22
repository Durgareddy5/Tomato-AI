import { newId, parseDecimal } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import type { ModelPrice, ModelSpec } from '@tomato/providers';
import type { PriceVersion, UsdInrRate } from './pricing.model';
import { pricingRepository } from './pricing.repository';

export interface SeedReport {
  inserted: string[];
  closed: string[];
  unchanged: number;
}

/** A catalog date (first UTC day) as the stored timestamp; null = since always. */
const startOf = (day: string | null) => (day === null ? '-infinity' : `${day}T00:00:00Z`);

const PRICE_SCALE = 6;
const samePrice = (a: string | null, b: string | null) =>
  a === null || b === null
    ? a === b
    : parseDecimal(a, PRICE_SCALE) === parseDecimal(b, PRICE_SCALE);

/**
 * Makes platform.provider_pricing contain every price version in the catalog
 * (§13.3: "seeded from catalog.ts"). Idempotent: a second run changes nothing.
 *
 * - A version already stored must have the SAME prices. If the catalog
 *   disagrees, the seed fails: silently editing a price would change what
 *   past charges claim to have cost. A price change is a NEW version (a
 *   later effectiveFrom) in the catalog.
 * - A new version closes the previous open one at its start, then is inserted.
 * - The USD->INR rate is stamped only on inserted rows; stored rows keep theirs.
 * - Versions no longer in the catalog stay: they are history.
 * Run it inside a transaction (the caller's), so it is all or nothing.
 */
/** Anything with a list price: a chat model (ModelSpec) or the embedding model. */
export type PricedModel = Pick<ModelSpec, 'provider' | 'id' | 'pricing'>;

export async function seedPricingFromCatalog(
  db: Queryable,
  /** Chat models and the embedding model alike: only who, which and the prices are read. */
  catalog: readonly PricedModel[],
  fx: UsdInrRate,
): Promise<SeedReport> {
  const report: SeedReport = { inserted: [], closed: [], unchanged: 0 };
  const stored = await pricingRepository.listAll(db);

  for (const spec of catalog) {
    const label = `${spec.provider}/${spec.id}`;
    const versions = spec.pricing.prices.map((price: ModelPrice, i, all) => ({
      price,
      from: startOf(price.effectiveFrom),
      to: i + 1 < all.length ? startOf(all[i + 1]!.effectiveFrom) : null,
    }));
    const mine = stored.filter((s) => s.provider === spec.provider && s.model === spec.id);

    for (const v of versions) {
      const existing = mine.find((s) => s.effectiveFrom === v.from);
      if (existing) {
        const same =
          samePrice(existing.inputPer1M, v.price.inputPer1M) &&
          samePrice(existing.cachedInputPer1M, v.price.cachedInputPer1M) &&
          samePrice(existing.outputPer1M, v.price.outputPer1M);
        if (!same) {
          throw new Error(
            `${label}: the stored price from ${v.from} differs from the catalog. ` +
              'Prices are never edited: add a new version with a later effectiveFrom.',
          );
        }
        if (existing.effectiveTo === null && v.to !== null) {
          await pricingRepository.close(db, existing.id, v.to);
          existing.effectiveTo = v.to;
          report.closed.push(`${label} @ ${v.from}`);
        } else if (existing.effectiveTo !== v.to) {
          throw new Error(
            `${label}: the stored version from ${v.from} ends at ${existing.effectiveTo}, the catalog says ${v.to}.`,
          );
        } else {
          report.unchanged++;
        }
        continue;
      }

      // A new version: the open one before it ends where this one starts.
      const open = mine.find((s) => s.effectiveTo === null);
      if (open && open.effectiveFrom !== v.from) {
        await pricingRepository.close(db, open.id, v.from);
        open.effectiveTo = v.from;
        report.closed.push(`${label} @ ${open.effectiveFrom}`);
      }
      const row: PriceVersion = {
        id: newId(),
        provider: spec.provider,
        model: spec.id,
        inputPer1M: v.price.inputPer1M,
        cachedInputPer1M: v.price.cachedInputPer1M,
        outputPer1M: v.price.outputPer1M,
        usdInrRate: fx.rate,
        usdInrRateDate: fx.date,
        usdInrRateSource: fx.source,
        priceSource: spec.pricing.source,
        priceCheckedOn: spec.pricing.checkedOn,
        effectiveFrom: v.from,
        effectiveTo: v.to,
      };
      await pricingRepository.insert(db, row);
      mine.push(row);
      report.inserted.push(`${label} @ ${v.from}`);
    }
  }
  return report;
}
