import type { Queryable } from '@tomato/db';
import type { PriceVersion } from './pricing-store';

interface Row {
  id: string;
  provider: string;
  model: string;
  fromMs: string | null;
  toMs: string | null;
  inputPer1M: string;
  cachedInputPer1M: string | null;
  outputPer1M: string;
  usdInrRate: string;
}

/**
 * Read-only (the control plane's seed writes prices). Prices and rates come
 * back as text, so they stay exact; times as epoch milliseconds, with the
 * open ends (-infinity, NULL) as NULL.
 */
export async function loadPriceVersions(db: Queryable): Promise<PriceVersion[]> {
  const { rows } = await db.query<Row>(
    `SELECT id,
            provider,
            model,
            CASE WHEN isfinite(effective_from)
                 THEN (extract(epoch FROM effective_from) * 1000)::bigint::text END AS "fromMs",
            (extract(epoch FROM effective_to) * 1000)::bigint::text            AS "toMs",
            input_per_1m::text        AS "inputPer1M",
            cached_input_per_1m::text AS "cachedInputPer1M",
            output_per_1m::text       AS "outputPer1M",
            usd_inr_rate::text        AS "usdInrRate"
       FROM platform.provider_pricing
      ORDER BY provider, model, effective_from`,
  );
  return rows.map((r) => ({
    id: r.id,
    provider: r.provider,
    model: r.model,
    fromMs: r.fromMs === null ? null : Number(r.fromMs),
    toMs: r.toMs === null ? null : Number(r.toMs),
    price: {
      inputPer1M: r.inputPer1M,
      cachedInputPer1M: r.cachedInputPer1M,
      outputPer1M: r.outputPer1M,
      usdInrRate: r.usdInrRate,
    },
  }));
}
