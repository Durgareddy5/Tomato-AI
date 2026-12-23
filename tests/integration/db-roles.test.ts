import { createPgPool, ensureRefundRole, type PgPool } from '@tomato/db';
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { hasInfra, integrationEnv } from './infra';

/**
 * The refund agent's role (§13.2) can use the refund schema, including the
 * trigger functions its tables call, and nothing of the platform's data.
 * A role is cluster-wide: this one has a random name and is dropped after.
 */
describe.skipIf(!hasInfra)('refund database role', () => {
  const role = `it_refund_${randomBytes(4).toString('hex')}`;
  const password = randomBytes(24).toString('hex');
  let owner: PgPool;
  let asRole: PgPool;

  beforeAll(async () => {
    owner = createPgPool({
      connectionString: integrationEnv.databaseUrl!,
      applicationName: 'it-roles',
    });
    await ensureRefundRole(owner, role, password);
    await ensureRefundRole(owner, role, password); // idempotent: the second run alters it
    const url = new URL(integrationEnv.databaseUrl!);
    url.username = role;
    url.password = password;
    asRole = createPgPool({ connectionString: url.toString(), applicationName: 'it-roles-refund' });
  });

  afterAll(async () => {
    await asRole?.end();
    if (owner) {
      await owner.query(`DROP OWNED BY "${role}"`);
      await owner.query(`DROP ROLE IF EXISTS "${role}"`);
      await owner.end();
    }
  });

  it('reads and writes the refund schema, triggers included', async () => {
    const c = await asRole.connect();
    try {
      await c.query('BEGIN');
      await c.query('SELECT count(*) FROM refund.orders');
      // Everything below is rolled back: the role's own rows, nothing left behind.
      const customerId = randomUUID();
      await c.query(
        `INSERT INTO refund.customers (id, email, name, phone, password_hash)
         VALUES ($1, $2, 'Role Test', '+910000000000', 'x')`,
        [customerId, `${role}@example.com`],
      );
      const conversationId = randomUUID();
      await c.query('INSERT INTO refund.conversations (id, customer_id) VALUES ($1, $2)', [
        conversationId,
        customerId,
      ]);
      // conversations' trigger calls platform.touch_updated_at()
      const touched = await c.query(
        'UPDATE refund.conversations SET turns = 1 WHERE id = $1 RETURNING updated_at',
        [conversationId],
      );
      expect(touched.rowCount).toBe(1);
    } finally {
      await c.query('ROLLBACK');
      c.release();
    }
  });

  it("cannot read or change the platform's data", async () => {
    for (const sql of [
      'SELECT * FROM platform.teams LIMIT 1',
      'SELECT * FROM platform.api_keys LIMIT 1',
      'SELECT * FROM platform.usage_ledger LIMIT 1',
      'SELECT * FROM obs.traces LIMIT 1',
      `UPDATE platform.budgets SET limit_inr = 0`,
    ]) {
      await expect(asRole.query(sql), sql).rejects.toMatchObject({ code: '42501' });
    }
  });

  it('refuses a bad role name and a short password', async () => {
    await expect(ensureRefundRole(owner, 'bad"name', password)).rejects.toThrow(/invalid role/);
    await expect(ensureRefundRole(owner, role, 'short')).rejects.toThrow(/16 characters/);
  });
});
