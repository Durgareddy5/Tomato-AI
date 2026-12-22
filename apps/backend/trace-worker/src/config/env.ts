import { baseEnvSchema, loadEnv } from '@tomato/core';
import { hostname } from 'node:os';
import { z } from 'zod';

const ms = (defaultMs: number, min: number) => z.coerce.number().int().min(min).default(defaultMs);

export const traceWorkerEnvSchema = baseEnvSchema.extend({
  /**
   * This process's name in the consumer group. Must be unique per running
   * worker (its pending entries are tracked under it); host + pid is.
   */
  WORKER_CONSUMER_NAME: z.string().min(1).default(`${hostname()}-${process.pid}`),
  /** Stream entries read per batch (one Postgres transaction each). */
  LEDGER_BATCH_SIZE: z.coerce.number().int().min(1).max(1000).default(100),
  /** How long one read waits for new entries before looping. */
  LEDGER_BLOCK_MS: ms(2_000, 1),
  /**
   * An entry delivered but not acknowledged for this long is taken over:
   * its worker crashed, or its write failed and must be retried.
   */
  LEDGER_CLAIM_IDLE_MS: ms(60_000, 1_000),
  /** How often budget counters are reconciled against the ledger. */
  RECONCILE_EVERY_MS: ms(60_000, 1_000),
});

export type TraceWorkerEnv = z.infer<typeof traceWorkerEnvSchema>;

export const loadTraceWorkerEnv = (source?: Record<string, string | undefined>): TraceWorkerEnv =>
  loadEnv(traceWorkerEnvSchema, source);
