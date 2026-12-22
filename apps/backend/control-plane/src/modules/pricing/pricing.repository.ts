import type { Queryable } from '@tomato/db';
import type { PriceVersion } from './pricing.model';

// ::text keeps numerics and dates exact and timezone-free on the way out.
const COLUMNS = `id, provider, model,
  input_per_1m::text AS "inputPer1M", cached_input_per_1m::text AS "cachedInputPer1M",
  output_per_1m::text AS "outputPer1M", usd_inr_rate::text AS "usdInrRate",
  usd_inr_rate_date::text AS "usdInrRateDate", usd_inr_rate_source AS "usdInrRateSource",
  price_source AS "priceSource", price_checked_on::text AS "priceCheckedOn",
  CASE WHEN effective_from = '-infinity' THEN '-infinity'
       ELSE to_char(effective_from AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END AS "effectiveFrom",
  to_char(effective_to AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS "effectiveTo"`;

export const pricingRepository = {
  async listAll(db: Queryable): Promise<PriceVersion[]> {
    const { rows } = await db.query<PriceVersion>(
      `SELECT ${COLUMNS} FROM platform.provider_pricing ORDER BY provider, model, effective_from`,
    );
    return rows;
  },

  async insert(db: Queryable, v: PriceVersion): Promise<void> {
    await db.query(
      `INSERT INTO platform.provider_pricing
         (id, provider, model, input_per_1m, cached_input_per_1m, output_per_1m,
          usd_inr_rate, usd_inr_rate_date, usd_inr_rate_source, price_source, price_checked_on,
          effective_from, effective_to)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        v.id,
        v.provider,
        v.model,
        v.inputPer1M,
        v.cachedInputPer1M,
        v.outputPer1M,
        v.usdInrRate,
        v.usdInrRateDate,
        v.usdInrRateSource,
        v.priceSource,
        v.priceCheckedOn,
        v.effectiveFrom,
        v.effectiveTo,
      ],
    );
  },

  /** Closes an open version: the only change the table allows. */
  async close(db: Queryable, id: string, effectiveTo: string): Promise<void> {
    await db.query(
      `UPDATE platform.provider_pricing SET effective_to = $2 WHERE id = $1 AND effective_to IS NULL`,
      [id, effectiveTo],
    );
  },
};
