import { createLogger } from '@tomato/observability';
import { loadTraceWorkerEnv } from './config/env';
import { createContainer } from './container';

const env = loadTraceWorkerEnv();
const logger = createLogger({
  service: 'trace-worker',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});
const container = createContainer(env, logger);
const stop = new AbortController();

logger.info({ consumer: env.WORKER_CONSUMER_NAME }, 'trace worker started');
const running = Promise.all([
  container.ledger.run(stop.signal),
  container.reconciler.run(stop.signal, env.RECONCILE_EVERY_MS),
  container.traces.run(stop.signal),
  container.spans.run(stop.signal),
  container.traceMaintenance.run(stop.signal, env.TRACE_MAINTAIN_EVERY_MS),
]);

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  stop.abort();
  // The current round ends within one read wait (LEDGER_BLOCK_MS,
  // TRACE_BLOCK_MS, also for spans). A batch that was committed but not yet acknowledged is
  // redelivered and written idempotently (traces and their rollups too),
  // and reconciliation and maintenance are idempotent, so stopping at any
  // point loses nothing.
  await running;
  await container.close();
  logger.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
