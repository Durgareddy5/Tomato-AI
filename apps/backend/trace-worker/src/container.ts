import { SPAN_STREAM, TRACE_STREAM, USAGE_STREAM } from '@tomato/core';
import { createPgPool, createRedis, withTransaction } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { TraceWorkerEnv } from './config/env';
import { LedgerConsumer } from './modules/ledger/ledger-consumer';
import { Reconciler } from './modules/reconcile/reconciler';
import { SpanConsumer } from './modules/spans/span-consumer';
import { TraceConsumer } from './modules/traces/trace-consumer';
import { TraceMaintenance } from './modules/traces/trace-maintenance';
import { TracePartitions } from './modules/traces/trace-partitions';

export function createContainer(env: TraceWorkerEnv, logger: Logger) {
  const pg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'trace-worker',
    logger,
  });
  // Not fail-fast: a worker waits for Redis to come back rather than dropping work.
  const redis = createRedis({ url: env.REDIS_URL, name: 'trace-worker', logger });
  const blockingRedis = createRedis({ url: env.REDIS_URL, name: 'trace-worker-read', logger });

  const ledger = new LedgerConsumer({
    redis,
    blockingRedis,
    runInTransaction: (fn) => withTransaction(pg, fn),
    logger,
    stream: USAGE_STREAM,
    consumer: env.WORKER_CONSUMER_NAME,
    batchSize: env.LEDGER_BATCH_SIZE,
    blockMs: env.LEDGER_BLOCK_MS,
    claimIdleMs: env.LEDGER_CLAIM_IDLE_MS,
  });

  // Under lock:reconcile, so with several workers one of them runs each time.
  const reconciler = new Reconciler({ redis, db: pg, logger });

  // Traces: a blocking connection of their own, so the two stream reads
  // never wait on each other.
  const traceBlockingRedis = createRedis({
    url: env.REDIS_URL,
    name: 'trace-worker-traces',
    logger,
  });
  const partitions = new TracePartitions(pg);
  const traces = new TraceConsumer({
    redis,
    blockingRedis: traceBlockingRedis,
    runInTransaction: (fn) => withTransaction(pg, fn),
    partitions,
    logger,
    stream: TRACE_STREAM,
    consumer: env.WORKER_CONSUMER_NAME,
    batchSize: env.TRACE_BATCH_SIZE,
    blockMs: env.TRACE_BLOCK_MS,
    claimIdleMs: env.TRACE_CLAIM_IDLE_MS,
    retentionDays: env.TRACE_RETENTION_DAYS,
  });
  // Application spans (§12.5): their own stream and blocking connection,
  // into the traces' daily partitions, with the traces' batch settings.
  const spanBlockingRedis = createRedis({
    url: env.REDIS_URL,
    name: 'trace-worker-spans',
    logger,
  });
  const spans = new SpanConsumer({
    redis,
    blockingRedis: spanBlockingRedis,
    runInTransaction: (fn) => withTransaction(pg, fn),
    partitions,
    logger,
    stream: SPAN_STREAM,
    consumer: env.WORKER_CONSUMER_NAME,
    batchSize: env.TRACE_BATCH_SIZE,
    blockMs: env.TRACE_BLOCK_MS,
    claimIdleMs: env.TRACE_CLAIM_IDLE_MS,
    retentionDays: env.TRACE_RETENTION_DAYS,
  });
  const traceMaintenance = new TraceMaintenance({
    db: pg,
    partitions,
    logger,
    traceRetentionDays: env.TRACE_RETENTION_DAYS,
    rollupRetentionDays: env.ROLLUP_RETENTION_DAYS,
  });

  return {
    pg,
    redis,
    ledger,
    reconciler,
    traces,
    spans,
    traceMaintenance,
    async close() {
      await Promise.allSettled([
        pg.end(),
        redis.quit(),
        blockingRedis.quit(),
        traceBlockingRedis.quit(),
        spanBlockingRedis.quit(),
      ]);
    },
  };
}
