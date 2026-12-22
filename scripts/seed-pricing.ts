/**
 * Seeds platform.provider_pricing from the model catalog and the embedding
 * model (idempotent).
 *   pnpm db:seed
 * Run after `pnpm db:migrate` (CI and deploy do both).
 */
import { createPgPool, withTransaction } from '@tomato/db';
import { GEMINI_EMBEDDING_MODEL, MODEL_CATALOG } from '@tomato/providers';
import { usdInrRateFromEnv } from '../apps/backend/control-plane/src/modules/pricing/fx';
import { seedPricingFromCatalog } from '../apps/backend/control-plane/src/modules/pricing/pricing.seed';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('DATABASE_URL must be set (.env)');

const fx = usdInrRateFromEnv(process.env);
const pool = createPgPool({ connectionString: databaseUrl, applicationName: 'seed-pricing' });
try {
  const report = await withTransaction(pool, (db) =>
    seedPricingFromCatalog(db, [...MODEL_CATALOG, GEMINI_EMBEDDING_MODEL], fx),
  );
  console.log(
    JSON.stringify(
      { usdInr: fx, inserted: report.inserted, closed: report.closed, unchanged: report.unchanged },
      null,
      2,
    ),
  );
} finally {
  await pool.end();
}
