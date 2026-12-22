import { createLogger } from '@tomato/observability';
import { createApp } from './app';
import { loadControlPlaneEnv } from './config/env';
import { createContainer } from './container';

const env = loadControlPlaneEnv();
const logger = createLogger({
  service: 'control-plane',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});
const container = createContainer(env, logger);

const app = createApp({
  logger,
  teams: container.teams,
  apiKeys: container.apiKeys,
  analytics: container.analytics,
  traces: container.traces,
  pipeline: container.pipeline,
  prompts: container.prompts,
  evals: container.evals,
  adminToken: env.ADMIN_TOKEN,
  evalHooks: {
    enabled: env.ENABLE_EVAL_HOOKS,
    perMinute: env.EVAL_HOOKS_PER_MINUTE,
    providers: container.providers,
  },
  readinessChecks: container.readinessChecks,
  trustProxyHops: env.TRUST_PROXY_HOPS,
});

const server = app.listen(env.CONTROL_PLANE_PORT, env.HOST, () => {
  logger.info(
    {
      port: env.CONTROL_PLANE_PORT,
      evalHooks: env.ENABLE_EVAL_HOOKS,
      providers: container.providers,
    },
    'control plane listening',
  );
});

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await container.close();
  logger.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
