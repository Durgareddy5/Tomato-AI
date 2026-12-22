import { USAGE_STREAM } from '@tomato/core';
import { createPgPool, createRedis, withTransaction } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { TraceWorkerEnv } from './config/env';
import { LedgerConsumer } from './modules/ledger/ledger-consumer';
import { Reconciler } from './modules/reconcile/reconciler';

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

  return {
    pg,
    redis,
    ledger,
    reconciler,
    async close() {
      await Promise.allSettled([pg.end(), redis.quit(), blockingRedis.quit()]);
    },
  };
}
