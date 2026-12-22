import { createPgPool } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { EvalRunnerEnv } from './config/env';
import { HttpGateway } from './modules/runs/gateway-client';
import { RunExecutor } from './modules/runs/run-executor';
import { PgRunStore } from './modules/runs/run-store';

/** Wires real dependencies from env. */
export function createContainer(env: EvalRunnerEnv, logger: Logger) {
  const pg = createPgPool({
    connectionString: env.DATABASE_URL,
    applicationName: 'eval-runner',
    max: 4,
    logger,
  });
  const executor = new RunExecutor({
    store: new PgRunStore(pg),
    gateway: new HttpGateway({
      baseUrl: env.GATEWAY_URL,
      apiKey: env.EVAL_RUNNER_API_KEY,
      timeoutMs: env.EVAL_CALL_TIMEOUT_MS,
    }),
    logger,
    concurrency: env.EVAL_CONCURRENCY,
    staleMs: env.EVAL_STALE_MS,
    maxRetries: env.EVAL_MAX_RETRIES,
  });
  return {
    pg,
    executor,
    async close() {
      await pg.end();
    },
  };
}
