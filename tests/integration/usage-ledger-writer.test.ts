import { newId, type UsageCharge, type UsageEvent } from '@tomato/core';
import { createPgPool, isPermanentDataError, writeUsageEvent, type PgClient } from '@tomato/db';
import { afterAll, describe, expect, it } from 'vitest';
import { hasInfra, integrationEnv } from './infra';

/**
 * The ledger writer against real Postgres (§7.2). Every test runs in a
 * transaction that is rolled back: the ledger is append-only, so tests never
 * commit rows into it.
 */
describe.skipIf(!hasInfra)('usage ledger writer (real Postgres)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-ledger-writer',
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

  /** A price version of its own (rolled back with the test), for the ledger's FK. */
  const insertPrice = (c: PgClient) =>
    c
      .query<{ id: string }>(
        `INSERT INTO platform.provider_pricing
           (id, provider, model, input_per_1m, output_per_1m, usd_inr_rate, usd_inr_rate_date,
            usd_inr_rate_source, price_source, price_checked_on, effective_from, effective_to)
         VALUES ($1, 'test', $2, 0.17, 0.36, 92.3532, '2026-12-21', 'RBI', 'test',
                 '2026-12-22', '2026-01-01', NULL)
         RETURNING id`,
        [newId(), `writer-test-${newId()}`],
      )
      .then((r) => r.rows[0]!.id);

  const T0 = Date.parse('2026-12-22T10:00:00.000Z');
  const ids = () => ({ requestId: `req_${newId()}`, teamId: newId(), keyId: newId() });

  const charge = (pricingId: string): UsageCharge => ({
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    pricingId,
    usdInrRate: '92.3532',
    promptTokens: 81,
    cachedTokens: 0,
    completionTokens: 42,
    reasoningTokens: 27,
    costUsd: '0.000028890000',
    costInr: '0.0026680839480000',
    estimated: false,
  });

  type Ids = ReturnType<typeof ids>;
  const reserve = (r: Ids, microInr: string, tokens: number, atMs: number): UsageEvent => ({
    v: 1,
    type: 'reserve',
    ...r,
    atMs,
    microInr,
    tokens,
    expiresAtMs: atMs + 300_000,
  });
  const settle = (r: Ids, c?: UsageCharge, reserved = true): UsageEvent => ({
    v: 1,
    type: 'settle',
    ...r,
    atMs: T0 + 900,
    requestAtMs: T0,
    reserved,
    microInr: c ? '2669' : '0',
    tokens: c ? 123 : 0,
    ...(c && { charge: c }),
  });
  const expire = (r: Ids): UsageEvent => ({
    v: 1,
    type: 'expire',
    requestId: r.requestId,
    teamId: r.teamId,
    atMs: T0 + 400_000,
  });

  const reservation = (c: PgClient, requestId: string) =>
    c
      .query(
        `SELECT team_id, key_id, reserved_inr, reserved_tokens, status,
                created_at, settled_at
           FROM platform.usage_reservations WHERE request_id = $1`,
        [requestId],
      )
      .then((r) => r.rows);
  const ledger = (c: PgClient, requestId: string) =>
    c
      .query(
        `SELECT team_id, key_id, kind, provider, model, pricing_id, usd_inr_rate,
                prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens,
                cost_usd, cost_inr, usage_estimated, created_at
           FROM platform.usage_ledger WHERE request_id = $1`,
        [requestId],
      )
      .then((r) => r.rows);
  const writeAll = async (c: PgClient, events: UsageEvent[]) => {
    for (const e of events) await writeUsageEvent(c, e);
  };

  it('a served request: the last reservation amount, status settled, and one exact charge row', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c);
      const r = ids();
      await writeAll(c, [
        reserve(r, '600000', 4352, T0 + 5),
        reserve(r, '200000', 1000, T0 + 50), // a fallback replaces the amount
        settle(r, charge(pricingId)),
      ]);
      expect(await reservation(c, r.requestId)).toEqual([
        {
          team_id: r.teamId,
          key_id: r.keyId,
          reserved_inr: '0.2000000000000000',
          reserved_tokens: '1000',
          status: 'settled',
          created_at: new Date(T0), // the admission time, carried by the settle
          settled_at: new Date(T0 + 900),
        },
      ]);
      expect(await ledger(c, r.requestId)).toEqual([
        {
          team_id: r.teamId,
          key_id: r.keyId,
          kind: 'charge',
          provider: 'groq',
          model: 'openai/gpt-oss-20b',
          pricing_id: pricingId,
          usd_inr_rate: '92.3532',
          prompt_tokens: 81,
          cached_tokens: 0,
          completion_tokens: 42,
          reasoning_tokens: 27,
          cost_usd: '0.000028890000',
          cost_inr: '0.0026680839480000',
          usage_estimated: false,
          created_at: new Date(T0), // admission time: the period it was admitted in
        },
      ]);
    });
  });

  it('an embedding is its own ledger row (kind embedding), once, even without a chat charge', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c);
      const embedding: UsageCharge = {
        ...charge(pricingId),
        provider: 'gemini',
        model: 'gemini-embedding-2',
        promptTokens: 20,
        completionTokens: 0,
        reasoningTokens: 0,
        costUsd: '0.000004000000',
        costInr: '0.0003694128000000',
      };
      // a served miss: the chat charge and the embedding
      type Settle = Extract<UsageEvent, { type: 'settle' }>;
      const withEmbedding = (e: UsageEvent): Settle => ({ ...(e as Settle), embedding });
      const served = ids();
      const both = withEmbedding(settle(served, charge(pricingId)));
      await writeAll(c, [reserve(served, '600000', 4352, T0 + 5), both, both]);
      const rows = await ledger(c, served.requestId);
      expect(rows.map((r) => [r.kind, r.model, r.prompt_tokens, r.cost_inr]).sort()).toEqual([
        ['charge', 'openai/gpt-oss-20b', 81, '0.0026680839480000'],
        ['embedding', 'gemini-embedding-2', 20, '0.0003694128000000'],
      ]);

      // a cache hit: no reservation, no chat charge, only the embedding
      const hit = ids();
      await writeAll(c, [withEmbedding(settle(hit, undefined, false))]);
      expect((await ledger(c, hit.requestId)).map((r) => r.kind)).toEqual(['embedding']);
    });
  });

  it('redelivery changes nothing: every event written twice still gives one charge', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c);
      const r = ids();
      const events = [reserve(r, '600000', 4352, T0 + 5), settle(r, charge(pricingId))];
      await writeAll(c, [...events, ...events]);
      expect(await ledger(c, r.requestId)).toHaveLength(1);
      expect((await reservation(c, r.requestId))[0]).toMatchObject({ status: 'settled' });
    });
  });

  const permutations = <T>(xs: T[]): T[][] =>
    xs.length <= 1
      ? [xs]
      : xs.flatMap((x, i) =>
          permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]),
        );

  it('any arrival order ends in the same rows (reserve, expire, late settle)', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c);
      const finals: unknown[] = [];
      for (const order of permutations(['reserve', 'expire', 'settle'] as const)) {
        const r = ids();
        const byType = {
          reserve: reserve(r, '600000', 4352, T0 + 5),
          expire: expire(r),
          settle: settle(r, charge(pricingId)),
        };
        await writeAll(
          c,
          order.map((t) => byType[t]),
        );
        const [row] = await reservation(c, r.requestId);
        const charges = await ledger(c, r.requestId);
        // Compare everything but the per-request ids.
        finals.push({ ...row, team_id: undefined, key_id: undefined, charges: charges.length });
        expect(row).toMatchObject({ team_id: r.teamId, key_id: r.keyId });
      }
      expect(finals).toHaveLength(6);
      for (const f of finals) expect(f).toEqual(finals[0]);
      expect(finals[0]).toMatchObject({
        status: 'settled', // never moved back by a late expire
        reserved_inr: '0.6000000000000000', // filled in even when the reserve came last
        created_at: new Date(T0), // the earliest known time (the settle's admission time)
        settled_at: new Date(T0 + 900),
        charges: 1,
      });
    });
  });

  it('nothing served: the reservation is released and nothing is charged', async () => {
    await inRollback(async (c) => {
      const r = ids();
      await writeAll(c, [reserve(r, '600000', 4352, T0 + 5), settle(r)]);
      expect((await reservation(c, r.requestId))[0]).toMatchObject({ status: 'released' });
      expect(await ledger(c, r.requestId)).toEqual([]);
    });
  });

  it('a team without a budget: charged, but no reservation row is invented', async () => {
    await inRollback(async (c) => {
      const pricingId = await insertPrice(c);
      const r = ids();
      await writeAll(c, [settle(r, charge(pricingId), false)]);
      expect(await reservation(c, r.requestId)).toEqual([]);
      expect(await ledger(c, r.requestId)).toHaveLength(1);
    });
  });

  it('an expired reservation stays expired until a settle arrives', async () => {
    await inRollback(async (c) => {
      const r = ids();
      await writeAll(c, [reserve(r, '600000', 4352, T0 + 5), expire(r)]);
      expect((await reservation(c, r.requestId))[0]).toMatchObject({
        status: 'expired',
        settled_at: null,
      });
    });
  });

  it('an unknown price version is a permanent data error (it would fail on every retry)', async () => {
    await inRollback(async (c) => {
      await c.query('SAVEPOINT s');
      const error = await writeUsageEvent(c, settle(ids(), charge(newId()))).catch((e) => e);
      await c.query('ROLLBACK TO SAVEPOINT s');
      expect(error).toMatchObject({ code: '23503' }); // foreign_key_violation
      expect(isPermanentDataError(error)).toBe(true);
    });
  });

  it('connection-type errors are not permanent (they are retried)', () => {
    expect(isPermanentDataError(new Error('Connection terminated unexpectedly'))).toBe(false);
    expect(isPermanentDataError({ code: '57P01' })).toBe(false); // admin_shutdown
    expect(isPermanentDataError({ code: '08006' })).toBe(false); // connection_failure
    expect(isPermanentDataError({ code: '22003' })).toBe(true); // numeric_value_out_of_range
  });
});
