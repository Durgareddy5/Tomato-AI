import { describe, expect, it } from 'vitest';
import { loadTraceWorkerEnv } from './env';

const minimal = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
};

describe('trace-worker env', () => {
  it('has safe defaults, and a consumer name unique to this process', () => {
    const env = loadTraceWorkerEnv(minimal);
    expect(env).toMatchObject({
      LEDGER_BATCH_SIZE: 100,
      LEDGER_BLOCK_MS: 2_000,
      LEDGER_CLAIM_IDLE_MS: 60_000,
      RECONCILE_EVERY_MS: 60_000,
      TRACE_BATCH_SIZE: 100,
      TRACE_BLOCK_MS: 2_000,
      TRACE_CLAIM_IDLE_MS: 60_000,
      TRACE_RETENTION_DAYS: 30,
      ROLLUP_RETENTION_DAYS: 90,
      TRACE_MAINTAIN_EVERY_MS: 3_600_000,
    });
    expect(env.WORKER_CONSUMER_NAME).toMatch(new RegExp(`-${process.pid}$`));
  });

  it.each([
    ['LEDGER_BATCH_SIZE', '0'],
    ['LEDGER_BATCH_SIZE', '5000'],
    ['LEDGER_CLAIM_IDLE_MS', '10'],
    ['RECONCILE_EVERY_MS', 'soon'],
    ['TRACE_BATCH_SIZE', '0'],
    ['TRACE_RETENTION_DAYS', '0'],
    ['ROLLUP_RETENTION_DAYS', '1.5'],
    ['TRACE_MAINTAIN_EVERY_MS', '1000'],
  ])('refuses %s=%s', (name, value) => {
    expect(() => loadTraceWorkerEnv({ ...minimal, [name]: value })).toThrow(new RegExp(name));
  });
});
