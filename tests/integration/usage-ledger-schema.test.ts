import { newId } from '@tomato/core';
import { createPgPool, type PgClient } from '@tomato/db';
import { afterAll, describe, expect, it } from 'vitest';
import { hasInfra, integrationEnv } from './infra';

/**
 * Migration 005 rules, proved against real Postgres. Every test runs inside a
 * transaction that is rolled back: the ledger is append-only, so tests must
 * never commit rows into it.
 */
describe.skipIf(!hasInfra)('pricing, reservations and ledger schema (migration 005)', () => {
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

  /** Runs a statement that must fail, inside a savepoint so the transaction survives. */
  async function rejects(c: PgClient, sql: string, params: unknown[], message: RegExp) {
    await c.query('SAVEPOINT s');
    await expect(c.query(sql, params)).rejects.toThrow(message);
    await c.query('ROLLBACK TO SAVEPOINT s');
  }

  const insertPrice = (c: PgClient, model: string, from: string, to: string | null) =>
    c
      .query<{ id: string }>(
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from, effective_to)
         VALUES ($1, 'test', $2, 0.17, 0.36, 92.3532, '2026-12-21', 'RBI', 'test', '2026-12-22', $3, $4)
         RETURNING id`,
        [newId(), model, from, to],
      )
      .then((r) => r.rows[0]!.id);

  const insertCharge = (c: PgClient, over: Record<string, unknown> = {}) => {
    const row = {
      id: newId(),
      request_id: 'req_test',
      team_id: newId(),
      kind: 'charge',
      pricing_id: null as string | null,
      usd_inr_rate: '92.3532',
      prompt_tokens: 10,
      cached_tokens: 0,
      completion_tokens: 5,
      reasoning_tokens: 0,
      cost_usd: '0.000003500000',
      cost_inr: '0.0003232362000000',
      created_at: '2026-12-22T10:00:00Z',
      ...over,
    };
    const cols = Object.keys(row);
    return c.query(
      `INSERT INTO platform.usage_ledger (${cols.join(', ')})
       VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')})`,
      Object.values(row),
    );
  };

  it('two price versions of one model may not overlap in time', async () => {
    await inRollback(async (c) => {
      await insertPrice(c, 'm', '-infinity', '2027-01-01T00:00:00Z');
      await insertPrice(c, 'm', '2027-01-01T00:00:00Z', null); // touching, not overlapping: fine
      await rejects(
        c,
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from)
         VALUES ($1, 'test', 'm', 1, 1, 92.3532, '2026-12-21', 'RBI', 'test', '2026-12-22', '2027-06-01')`,
        [newId()],
        /provider_pricing_no_overlap/,
      );
    });
  });

  it('a price row can only be closed, never edited or deleted', async () => {
    await inRollback(async (c) => {
      const id = await insertPrice(c, 'm', '-infinity', null);
      await rejects(
        c,
        `UPDATE platform.provider_pricing SET output_per_1m = 9 WHERE id = $1`,
        [id],
        /only closing/,
      );
      await rejects(
        c,
        `DELETE FROM platform.provider_pricing WHERE id = $1`,
        [id],
        /cannot be deleted/,
      );
      await c.query(
        `UPDATE platform.provider_pricing SET effective_to = '2027-01-01' WHERE id = $1`,
        [id],
      );
      await rejects(
        c,
        `UPDATE platform.provider_pricing SET effective_to = '2028-01-01' WHERE id = $1`,
        [id],
        /only closing/,
      );
    });
  });

  it('the ledger is append-only and stores costs exactly (12 / 16 decimals)', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c, 'm', '-infinity', null);
      await insertCharge(c, {
        pricing_id: pricingId,
        cost_usd: '0.000001700000',
        cost_inr: '0.0001570004400000',
      });
      const { rows } = await c.query(
        `SELECT cost_usd, cost_inr FROM platform.usage_ledger WHERE request_id = 'req_test'`,
      );
      expect(rows[0]).toEqual({ cost_usd: '0.000001700000', cost_inr: '0.0001570004400000' });
      await rejects(c, `UPDATE platform.usage_ledger SET cost_inr = 0`, [], /append-only/);
      await rejects(c, `DELETE FROM platform.usage_ledger`, [], /append-only/);
    });
  });

  it('a request is charged once per kind; adjustments may repeat and be negative', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c, 'm', '-infinity', null);
      const teamId = newId();
      await insertCharge(c, { pricing_id: pricingId, team_id: teamId });
      await c.query('SAVEPOINT s');
      await expect(insertCharge(c, { pricing_id: pricingId, team_id: teamId })).rejects.toThrow(
        /usage_ledger_request_kind_key/,
      );
      await c.query('ROLLBACK TO SAVEPOINT s');
      const adjustment = {
        team_id: teamId,
        kind: 'adjustment',
        usd_inr_rate: null,
        cost_usd: '0',
        cost_inr: '-0.0001000000000000',
        prompt_tokens: 0,
        completion_tokens: 0,
      };
      await insertCharge(c, adjustment);
      await insertCharge(c, adjustment);
    });
  });

  it('rejects impossible rows: negative charges, unpriced charges, cached > prompt', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c, 'm', '-infinity', null);
      for (const [over, message] of [
        [{ pricing_id: pricingId, cost_inr: '-1' }, /check/i],
        [{ pricing_id: null }, /check/i],
        [{ pricing_id: pricingId, cached_tokens: 11 }, /check/i],
        [{ pricing_id: pricingId, reasoning_tokens: 6 }, /check/i],
      ] as const) {
        await c.query('SAVEPOINT s');
        await expect(insertCharge(c, over)).rejects.toThrow(message);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
    });
  });

  it('v_budget_usage sums per IST day and month, excluding the platform account', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c, 'm', '-infinity', null);
      const team = newId();
      // 2026-12-31 20:00 UTC is 2027-01-01 01:30 IST: next day AND next month in IST.
      await insertCharge(c, {
        request_id: 'a',
        team_id: team,
        pricing_id: pricingId,
        created_at: '2026-12-31T18:00:00Z',
        cost_inr: '1.5',
      });
      await insertCharge(c, {
        request_id: 'b',
        team_id: team,
        pricing_id: pricingId,
        created_at: '2026-12-31T20:00:00Z',
        cost_inr: '2.25',
      });
      await insertCharge(c, {
        request_id: 'c',
        team_id: null,
        kind: 'shadow',
        pricing_id: pricingId,
        created_at: '2026-12-31T20:00:00Z',
        cost_inr: '9',
      });
      const { rows } = await c.query(
        `SELECT period, period_start::text, spent_inr::text, spent_tokens::int
           FROM platform.v_budget_usage WHERE team_id = $1 ORDER BY period, period_start`,
        [team],
      );
      expect(rows).toEqual([
        {
          period: 'daily',
          period_start: '2026-12-31',
          spent_inr: '1.5000000000000000',
          spent_tokens: 15,
        },
        {
          period: 'daily',
          period_start: '2027-01-01',
          spent_inr: '2.2500000000000000',
          spent_tokens: 15,
        },
        {
          period: 'monthly',
          period_start: '2026-12-01',
          spent_inr: '1.5000000000000000',
          spent_tokens: 15,
        },
        {
          period: 'monthly',
          period_start: '2027-01-01',
          spent_inr: '2.2500000000000000',
          spent_tokens: 15,
        },
      ]);
    });
  });
});
