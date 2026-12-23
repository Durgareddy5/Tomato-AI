/**
 * The refund agent's own database role (§13.2), on the deployment:
 *
 *   pnpm db:roles
 *
 * Creates `tomato_refund` (or resets its password) with REFUND_DB_PASSWORD
 * and grants it the refund schema only. Run after `pnpm db:migrate` on every
 * deploy (scripts/deploy.sh does): idempotent. The refund agent then
 * connects as this role; the other services keep the owner role (§22).
 */
import { createPgPool, ensureRefundRole } from '@tomato/db';

const REFUND_DB_ROLE = 'tomato_refund';

const { DATABASE_URL, REFUND_DB_PASSWORD } = process.env;
if (!DATABASE_URL || !REFUND_DB_PASSWORD) {
  throw new Error('DATABASE_URL and REFUND_DB_PASSWORD must be set (.env)');
}

const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'db-roles' });
try {
  await ensureRefundRole(pool, REFUND_DB_ROLE, REFUND_DB_PASSWORD);
  console.log(`role ${REFUND_DB_ROLE}: ready (refund schema only)`);
} finally {
  await pool.end();
}
