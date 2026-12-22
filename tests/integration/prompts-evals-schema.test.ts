import { newId } from '@tomato/core';
import { createPgPool, type PgClient } from '@tomato/db';
import { afterAll, describe, expect, it } from 'vitest';
import { hasInfra, integrationEnv } from './infra';

/**
 * Migration 011 rules, proved against real Postgres: what the database
 * itself refuses, whatever code writes to it. Every test runs inside a
 * transaction that is rolled back (the tables are immutable: rows could not
 * be cleaned up otherwise).
 */
describe.skipIf(!hasInfra)('prompts and evals schema (migration 011)', () => {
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

  /** A statement that must fail, inside a savepoint so the transaction survives. */
  async function rejects(c: PgClient, sql: string, params: unknown[], message: RegExp) {
    await c.query('SAVEPOINT s');
    await expect(c.query(sql, params)).rejects.toThrow(message);
    await c.query('ROLLBACK TO SAVEPOINT s');
  }

  /** A team with two prompts, each with one version. */
  async function fixture(c: PgClient) {
    const team = newId();
    await c.query(`INSERT INTO platform.teams (id, name) VALUES ($1, $2)`, [
      team,
      `schema-${team}`,
    ]);
    const prompt = async (name: string) => {
      const id = newId();
      const version = newId();
      await c.query(`INSERT INTO platform.prompts (id, team_id, name) VALUES ($1, $2, $3)`, [
        id,
        team,
        name,
      ]);
      await c.query(
        `INSERT INTO platform.prompt_versions (id, prompt_id, version, template, message, author)
         VALUES ($1, $2, 1, 'Hello', 'first', 'test')`,
        [version, id],
      );
      return { id, version };
    };
    return { team, a: await prompt('prompt-a'), b: await prompt('prompt-b') };
  }

  it("a label can only point at its own prompt's version", async () => {
    await inRollback(async (c) => {
      const { a, b } = await fixture(c);
      await c.query(
        `INSERT INTO platform.prompt_labels (prompt_id, label, version_id) VALUES ($1, 'production', $2)`,
        [a.id, a.version],
      );
      await rejects(
        c,
        `INSERT INTO platform.prompt_labels (prompt_id, label, version_id) VALUES ($1, 'staging', $2)`,
        [a.id, b.version],
        /foreign key/,
      );
      await rejects(
        c,
        `INSERT INTO platform.prompt_labels (prompt_id, label, version_id) VALUES ($1, 'Prod Label', $2)`,
        [a.id, a.version],
        /check constraint/,
      );
    });
  });

  it('versions, promotions and results cannot be changed or deleted', async () => {
    await inRollback(async (c) => {
      const { a } = await fixture(c);
      await rejects(
        c,
        `DELETE FROM platform.prompt_versions WHERE id = $1`,
        [a.version],
        /append-only/,
      );
      await c.query(
        `INSERT INTO platform.prompt_promotions (id, prompt_id, label, to_version_id, reason, actor)
         VALUES ($1, $2, 'production', $3, 'first', 'test')`,
        [newId(), a.id, a.version],
      );
      await rejects(
        c,
        `UPDATE platform.prompt_promotions SET reason = 'rewritten' WHERE prompt_id = $1`,
        [a.id],
        /append-only/,
      );
    });
  });

  it('prompt names, template size and version numbers are bounded', async () => {
    await inRollback(async (c) => {
      const { team, a } = await fixture(c);
      await rejects(
        c,
        `INSERT INTO platform.prompts (id, team_id, name) VALUES ($1, $2, 'Has Spaces')`,
        [newId(), team],
        /check/,
      );
      await rejects(
        c,
        `INSERT INTO platform.prompts (id, team_id, name) VALUES ($1, $2, 'prompt-a')`,
        [newId(), team],
        /unique/,
      );
      await rejects(
        c,
        `INSERT INTO platform.prompt_versions (id, prompt_id, version, template, message, author)
         VALUES ($1, $2, 1, 'again', 'dup', 'test')`,
        [newId(), a.id],
        /unique/,
      );
      await rejects(
        c,
        `INSERT INTO platform.prompt_versions (id, prompt_id, version, template, message, author)
         VALUES ($1, $2, 2, $3, 'huge', 'test')`,
        [newId(), a.id, 'x'.repeat(20_001)],
        /check/,
      );
    });
  });

  it('a result is either scored or an error, never both or neither; one per cell', async () => {
    await inRollback(async (c) => {
      const { team, a } = await fixture(c);
      const dataset = newId();
      const dv = newId();
      const kase = newId();
      const run = newId();
      await c.query(
        `INSERT INTO platform.eval_datasets (id, team_id, name) VALUES ($1, $2, 'cases')`,
        [dataset, team],
      );
      await c.query(
        `INSERT INTO platform.eval_dataset_versions (id, dataset_id, version, message, case_count, created_by)
         VALUES ($1, $2, 1, 'one', 1, 'test')`,
        [dv, dataset],
      );
      await c.query(
        `INSERT INTO platform.eval_cases (id, dataset_version_id, position, name, input, expected, scorer)
         VALUES ($1, $2, 1, 'c', '{}', '{}', 'exact_decision')`,
        [kase, dv],
      );
      await c.query(
        `INSERT INTO platform.eval_runs (id, team_id, prompt_id, dataset_version_id, prompt_version_ids, models, created_by)
         VALUES ($1, $2, $3, $4, ARRAY[$5::uuid], ARRAY['mock-fast'], 'test')`,
        [run, team, a.id, dv, a.version],
      );
      const result = (correct: boolean | null, error: string | null) =>
        c.query(
          `INSERT INTO platform.eval_results (id, run_id, case_id, prompt_version_id, model, correct, error)
           VALUES ($1, $2, $3, $4, 'mock-fast', $5, $6)`,
          [newId(), run, kase, a.version, correct, error],
        );
      for (const [correct, error] of [
        [true, 'both'],
        [null, null],
      ] as const) {
        await c.query('SAVEPOINT s');
        await expect(result(correct, error)).rejects.toThrow(/check/);
        await c.query('ROLLBACK TO SAVEPOINT s');
      }
      await result(true, null);
      await c.query('SAVEPOINT s');
      await expect(result(null, 'again')).rejects.toThrow(/unique/);
      await c.query('ROLLBACK TO SAVEPOINT s');

      // A finished run has finished_at, an unfinished one does not.
      await rejects(
        c,
        `UPDATE platform.eval_runs SET status = 'succeeded' WHERE id = $1`,
        [run],
        /check/,
      );
      await c.query(
        `UPDATE platform.eval_runs SET status = 'succeeded', finished_at = now() WHERE id = $1`,
        [run],
      );
    });
  });
});
