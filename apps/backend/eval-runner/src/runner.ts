import { createLogger } from '@tomato/observability';
import { loadEvalRunnerEnv } from './config/env';
import { createContainer } from './container';

const env = loadEvalRunnerEnv();
const logger = createLogger({
  service: 'eval-runner',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});
const container = createContainer(env, logger);
const stop = new AbortController();

logger.info({ gateway: env.GATEWAY_URL, concurrency: env.EVAL_CONCURRENCY }, 'eval runner started');
const running = container.executor.run(stop.signal, env.EVAL_POLL_MS);

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  // In-flight calls are cancelled; their cells were not recorded, and the
  // run goes back to the queue, so another runner (or this one, restarted)
  // resumes it with nothing lost and nothing scored twice.
  stop.abort();
  await running;
  await container.close();
  logger.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
