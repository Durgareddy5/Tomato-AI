import { emptyHistogram, HISTOGRAM_BUCKETS, TRACE_STATUSES } from '@tomato/core';
import { createPgPool, type PgClient } from '@tomato/db';
import { afterAll, describe, expect, it } from 'vitest';
import { DDL_TEST_TIMEOUT_MS, hasInfra, integrationEnv, lockTraceTables } from './infra';

/**
 * Migration 006 rules, proved against real Postgres. Every test runs inside
 * a transaction that is rolled back, partitions included (DDL is
 * transactional in Postgres). Test days are far from real data (2030, and
 * 2001 for retention), so no test can drop or lock a real partition.
 */
describe.skipIf(!hasInfra)(
  'traces schema (migration 006)',
  { timeout: DDL_TEST_TIMEOUT_MS },
  () => {
    const pool = createPgPool({
      connectionString: integrationEnv.databaseUrl ?? '',
      applicationName: 'it',
    });
    afterAll(() => pool.end());

    async function inRollback(fn: (c: PgClient) => Promise<void>) {
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        await lockTraceTables(c); // these tests create partitions: see lockTraceTables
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

    const ensure = (c: PgClient, day: string) =>
      c
        .query<{ n: number }>('SELECT obs.ensure_day_partitions($1) AS n', [day])
        .then((r) => r.rows[0]!.n);

    const INSERT_TRACE = `
    INSERT INTO obs.traces (request_id, created_at, trace_id, span_id, status, http_status,
                            stream, fallback_used, attempt_count, latency_ms)
    VALUES ($1, $2, $3, $4, $5, $6, false, false, 0, 12.5)
    ON CONFLICT DO NOTHING`;
    const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
    const SPAN_ID = '00f067aa0ba902b7';
    const trace = (
      c: PgClient,
      requestId: string,
      at: string,
      over: { traceId?: string; spanId?: string; status?: string; http?: number } = {},
    ) =>
      c.query(INSERT_TRACE, [
        requestId,
        at,
        over.traceId ?? TRACE_ID,
        over.spanId ?? SPAN_ID,
        over.status ?? 'success',
        over.http ?? 200,
      ]);

    it('daily partitions are UTC days: created once, rows routed by created_at', async () => {
      await inRollback(async (c) => {
        expect(await ensure(c, '2030-06-15')).toBe(3); // traces, attempts, spans
        expect(await ensure(c, '2030-06-15')).toBe(0); // idempotent
        await ensure(c, '2030-06-16');
        await trace(c, 'test-last-ms', '2030-06-15T23:59:59.999Z');
        await trace(c, 'test-midnight', '2030-06-16T00:00:00Z');
        const { rows } = await c.query<{ request_id: string; part: string }>(
          `SELECT request_id, tableoid::regclass::text AS part FROM obs.traces
          WHERE request_id IN ('test-last-ms', 'test-midnight') ORDER BY request_id`,
        );
        expect(rows).toEqual([
          { request_id: 'test-last-ms', part: 'obs.traces_20300615' },
          { request_id: 'test-midnight', part: 'obs.traces_20300616' },
        ]);
      });
    });

    it('a row for a day without a partition is refused (there is no default partition)', async () => {
      await inRollback(async (c) => {
        await rejects(
          c,
          INSERT_TRACE,
          ['test-nowhere', '2030-07-01T10:00:00Z', TRACE_ID, SPAN_ID, 'success', 200],
          /no partition/,
        );
      });
    });

    it('one row per request: a redelivered event is a no-op, many requests may share a trace_id', async () => {
      await inRollback(async (c) => {
        await ensure(c, '2030-06-15');
        const at = '2030-06-15T10:00:00Z';
        expect((await trace(c, 'test-a', at)).rowCount).toBe(1);
        expect((await trace(c, 'test-a', at)).rowCount).toBe(0); // redelivery
        expect((await trace(c, 'test-b', at, { spanId: 'b7ad6b7169203331' })).rowCount).toBe(1);
        const { rows } = await c.query(
          // Only this test's ids: other suites commit test rows that may share the trace id.
          `SELECT count(*)::int AS n FROM obs.traces
          WHERE trace_id = $1 AND request_id IN ('test-a', 'test-b')`,
          [TRACE_ID],
        );
        expect(rows[0]).toEqual({ n: 2 });
      });
    });

    it('status matches TRACE_STATUSES of @tomato/core exactly', async () => {
      await inRollback(async (c) => {
        await ensure(c, '2030-06-15');
        for (const [i, status] of TRACE_STATUSES.entries()) {
          await trace(c, `test-status-${i}`, '2030-06-15T10:00:00Z', { status });
        }
        await rejects(
          c,
          INSERT_TRACE,
          ['test-bad', '2030-06-15T10:00:00Z', TRACE_ID, SPAN_ID, 'weird', 200],
          /traces_status_check/,
        );
      });
    });

    it('trace context ids must be W3C lowercase hex', async () => {
      await inRollback(async (c) => {
        await ensure(c, '2030-06-15');
        const at = '2030-06-15T10:00:00Z';
        await rejects(
          c,
          INSERT_TRACE,
          ['test-x', at, TRACE_ID.toUpperCase(), SPAN_ID, 'success', 200],
          /trace_id_check/,
        );
        await rejects(
          c,
          INSERT_TRACE,
          ['test-x', at, TRACE_ID, 'abc', 'success', 200],
          /span_id_check/,
        );
      });
    });

    it('rollups: histograms add element by element on conflict', async () => {
      await inRollback(async (c) => {
        const h = (bucket: number, n: number) => {
          const arr = emptyHistogram();
          arr[bucket] = n;
          return arr;
        };
        const upsert = (latency: number[]) =>
          c.query(
            `INSERT INTO obs.metrics_rollup_1m (minute, team_id, provider, model, route,
             requests, successes, errors_4xx, errors_429, errors_5xx, client_aborted, fallbacks,
             streams, usage_estimated, prompt_tokens, completion_tokens, cost_inr, latency_sum_ms,
             latency_hist, ttft_hist, overhead_hist)
           VALUES ('2030-06-15T10:00:00Z', '00000000-0000-0000-0000-000000000000', 'p', 'm', '',
             1, 1, 0, 0, 0, 0, 0, 0, 0, 10, 5, 0.25, 100, $1, $2, $2)
           ON CONFLICT (minute, team_id, provider, model, route) DO UPDATE SET
             requests = obs.metrics_rollup_1m.requests + EXCLUDED.requests,
             cost_inr = obs.metrics_rollup_1m.cost_inr + EXCLUDED.cost_inr,
             latency_hist = obs.add_counts(obs.metrics_rollup_1m.latency_hist, EXCLUDED.latency_hist)`,
            [latency, emptyHistogram()],
          );
        await upsert(h(40, 2));
        await upsert(h(40, 1));
        await upsert(h(90, 5));
        const { rows } = await c.query<{ requests: number; cost: string; hist: number[] }>(
          `SELECT requests, cost_inr::text AS cost, latency_hist AS hist FROM obs.metrics_rollup_1m
          WHERE minute = '2030-06-15T10:00:00Z' AND provider = 'p'`,
        );
        expect(rows[0]!.requests).toBe(3);
        expect(rows[0]!.cost).toBe('0.7500000000000000');
        expect(rows[0]!.hist).toHaveLength(HISTOGRAM_BUCKETS);
        expect([rows[0]!.hist[40], rows[0]!.hist[90]]).toEqual([3, 5]);
      });
    });

    it('rollups: whole minutes only, and histograms of exactly 164 buckets', async () => {
      await inRollback(async (c) => {
        const insert = (minute: string, hist: number[]) =>
          `INSERT INTO obs.metrics_rollup_1m VALUES ('${minute}', '00000000-0000-0000-0000-000000000000',
           '', '', '', 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
           '{${hist.join(',')}}', '{${emptyHistogram().join(',')}}', '{${emptyHistogram().join(',')}}')`;
        await rejects(c, insert('2030-06-15T10:00:30Z', emptyHistogram()), [], /minute_check/);
        await rejects(c, insert('2030-06-15T10:00:00Z', [1, 2, 3]), [], /latency_hist_check/);
      });
    });

    it('retention drops whole days before the cutoff, in all three tables', async () => {
      await inRollback(async (c) => {
        await ensure(c, '2001-01-01');
        await ensure(c, '2001-01-02');
        expect(
          (await c.query<{ n: number }>(`SELECT obs.drop_partitions_before('2001-01-02') AS n`))
            .rows[0]!.n,
        ).toBe(3);
        const { rows } = await c.query<{ relname: string }>(
          `SELECT relname FROM pg_class WHERE relname ~ '_2001010[12]$' AND relkind = 'r' ORDER BY 1`,
        );
        expect(rows.map((r) => r.relname)).toEqual([
          'trace_attempts_20010102',
          'trace_spans_20010102',
          'traces_20010102',
        ]);
      });
    });

    it('two workers racing to create the same day: the second waits, then counts it as done', async () => {
      // The one test that must COMMIT partitions (the race needs A's to be
      // committed while B waits), so it uses its own day and always drops them.
      const day = '2030-08-01';
      const parents = ['traces', 'trace_attempts', 'trace_spans'];
      const a = await pool.connect();
      const b = await pool.connect();
      try {
        await a.query('BEGIN');
        await lockTraceTables(a);
        expect(await ensure(a, day)).toBe(3); // A holds the advisory lock until it commits
        const second = ensure(b, day); // B finds no partition yet, so it waits for the lock
        await new Promise((r) => setTimeout(r, 300));
        await a.query('COMMIT');
        expect(await second).toBe(0); // "already exists" counted as done, no error
      } finally {
        await a.query('ROLLBACK').catch(() => undefined);
        // A bare DROP locks the partition, then its parent: the reverse of a reader.
        await a.query('BEGIN');
        await lockTraceTables(a);
        await a.query(`DROP TABLE IF EXISTS ${parents.map((t) => `obs.${t}_20300801`).join(', ')}`);
        await a.query('COMMIT');
        a.release();
        b.release();
      }
    });
  },
);
