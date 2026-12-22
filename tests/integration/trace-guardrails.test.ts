import type { TraceEvent } from '@tomato/core';
import { createPgPool, type PgClient } from '@tomato/db';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { writeTraceBatch } from '../../apps/backend/trace-worker/src/modules/traces/trace-store';
import { testRequestId, testUuid } from '../../apps/backend/gateway/src/test-support/test-ids';
import { hasInfra, integrationEnv } from './infra';

/**
 * Phase 7 in the trace worker (§8.2, §10.1): guardrail columns, previews,
 * and the PII restore audit, on real Postgres (migrations 008 + 009).
 *
 * pii_restore_audit is append-only (a trigger refuses DELETE), so nothing
 * here is committed: each test runs in its own short transaction that is
 * rolled back.
 */
describe.skipIf(!hasInfra)('trace worker: guardrails and the restore audit (real Postgres)', () => {
  const pool = createPgPool({
    connectionString: integrationEnv.databaseUrl ?? '',
    applicationName: 'it-trace-guardrails',
  });
  afterAll(() => pool.end());

  async function inRollback(fn: (db: PgClient) => Promise<void>) {
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      await fn(db);
    } finally {
      await db.query('ROLLBACK');
      db.release();
    }
  }

  const event = (over: Partial<TraceEvent> = {}): TraceEvent => ({
    v: 1,
    requestId: testRequestId(),
    traceId: randomBytes(16).toString('hex'),
    spanId: randomBytes(8).toString('hex'),
    atMs: Date.now(), // today: its partition always exists
    teamId: testUuid(),
    keyId: testUuid(),
    status: 'success',
    httpStatus: 200,
    stream: false,
    fallback: false,
    attempts: [],
    skipped: [],
    latencyMs: 12,
    timings: {},
    ...over,
  });

  it('stores what the guardrails did, and previews, in the trace row', async () => {
    await inRollback(async (db) => {
      const e = event({
        guardrails: {
          piiMode: 'restore',
          piiTypes: ['PHONE', 'EMAIL'],
          piiVault: 'stored',
          piiApplied: 'tokens',
          piiScope: 's:conv-1',
          piiRestored: { PHONE: 2, EMAIL: 1 },
          schemaResult: 'repaired',
          repair: 'attempted',
        },
        previews: { prompt: 'call [PHONE_a7f3c9d2e1]', response: 'calling [PHONE_a7f3c9d2e1]' },
      });
      expect(await writeTraceBatch(db, [e])).toEqual({ inserted: 1, duplicates: 0, audited: 2 });
      const { rows } = await db.query(
        `SELECT pii_mode, pii_types, pii_vault, pii_applied, pii_restored, blocked_topic,
                schema_valid, repair_used, prompt_preview, response_preview
           FROM obs.traces WHERE request_id = $1`,
        [e.requestId],
      );
      expect(rows[0]).toEqual({
        pii_mode: 'restore',
        pii_types: ['PHONE', 'EMAIL'],
        pii_vault: 'stored',
        pii_applied: 'tokens',
        pii_restored: 3,
        blocked_topic: null,
        schema_valid: true,
        repair_used: true,
        prompt_preview: 'call [PHONE_a7f3c9d2e1]',
        response_preview: 'calling [PHONE_a7f3c9d2e1]',
      });
      const audit = await db.query(
        `SELECT team_id, scope, token_type, restored FROM platform.pii_restore_audit
          WHERE request_id = $1 ORDER BY token_type`,
        [e.requestId],
      );
      expect(audit.rows).toEqual([
        { team_id: e.teamId, scope: 's:conv-1', token_type: 'EMAIL', restored: 1 },
        { team_id: e.teamId, scope: 's:conv-1', token_type: 'PHONE', restored: 2 },
      ]);
    });
  });

  it('a redelivered event adds no second audit row', async () => {
    await inRollback(async (db) => {
      const e = event({
        guardrails: { piiMode: 'restore', piiScope: 'r:x1', piiRestored: { PAN: 1 } },
      });
      await writeTraceBatch(db, [e]);
      expect(await writeTraceBatch(db, [e])).toEqual({ inserted: 0, duplicates: 1, audited: 0 });
      const { rows } = await db.query(
        `SELECT count(*)::int AS n FROM platform.pii_restore_audit WHERE request_id = $1`,
        [e.requestId],
      );
      expect(rows[0].n).toBe(1);
    });
  });

  it('a restore-API event is audit only: no trace row, no rollup', async () => {
    await inRollback(async (db) => {
      const team = testUuid();
      const e = event({
        kind: 'pii_restore',
        teamId: team,
        guardrails: { piiMode: 'tokenize_only', piiScope: 'r:req_9', piiRestored: { PHONE: 1 } },
      });
      expect(await writeTraceBatch(db, [e])).toEqual({ inserted: 0, duplicates: 0, audited: 1 });
      const traces = await db.query(`SELECT 1 FROM obs.traces WHERE request_id = $1`, [
        e.requestId,
      ]);
      expect(traces.rows).toHaveLength(0);
      const rollups = await db.query(`SELECT 1 FROM obs.metrics_rollup_1m WHERE team_id = $1`, [
        team,
      ]);
      expect(rollups.rows).toHaveLength(0);
    });
  });

  it('a blocked request, and requests without guardrail data, map to the right NULLs', async () => {
    await inRollback(async (db) => {
      const blocked = event({
        status: 'policy_blocked',
        httpStatus: 400,
        errorCode: 'content_policy_violation',
        guardrails: { blockedTopic: 'crypto trading' },
        previews: { prompt: 'crypto trading tips' },
      });
      const plain = event();
      await writeTraceBatch(db, [blocked, plain]);
      const { rows } = await db.query(
        `SELECT request_id, status, blocked_topic, pii_mode, pii_restored, schema_valid, repair_used,
                prompt_preview, response_preview
           FROM obs.traces WHERE request_id = ANY($1)`,
        [[blocked.requestId, plain.requestId]],
      );
      const byId = new Map(rows.map((r) => [r.request_id, r]));
      expect(byId.get(blocked.requestId)).toMatchObject({
        status: 'policy_blocked',
        blocked_topic: 'crypto trading',
        pii_mode: null,
        pii_restored: null,
        schema_valid: null,
        repair_used: null,
        prompt_preview: 'crypto trading tips',
        response_preview: null,
      });
      expect(byId.get(plain.requestId)).toMatchObject({ blocked_topic: null, schema_valid: null });
    });
  });

  it('the audit table refuses updates and deletes, and unknown token types', async () => {
    await inRollback(async (db) => {
      const e = event({
        guardrails: { piiMode: 'restore', piiScope: 'r:y', piiRestored: { EMAIL: 1 } },
      });
      await writeTraceBatch(db, [e]);
      await db.query('SAVEPOINT s');
      await expect(
        db.query(`DELETE FROM platform.pii_restore_audit WHERE request_id = $1`, [e.requestId]),
      ).rejects.toMatchObject({ code: '23001' }); // restrict_violation
      await db.query('ROLLBACK TO SAVEPOINT s');
      await expect(
        db.query(
          `INSERT INTO platform.pii_restore_audit (request_id, team_id, scope, token_type, restored, at)
           VALUES ('x', $1, 'r:x', 'SSN', 1, now())`,
          [e.teamId],
        ),
      ).rejects.toMatchObject({ code: '23514' }); // check_violation
    });
  });
});
