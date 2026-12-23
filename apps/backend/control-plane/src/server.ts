import { createLogger } from '@tomato/observability';
import { createApp } from './app';
import { adminCookieSecure, loadControlPlaneEnv } from './config/env';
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
  console: {
    sessions: container.sessions,
    budgets: container.budgets,
    routing: container.routing,
    db: container.pg,
    redis: container.redis,
    configuredProviders: container.providers,
    cookieSecure: adminCookieSecure(env),
    sessionTtlMs: env.ADMIN_SESSION_TTL_HOURS * 3_600_000,
    loginPerMinute: env.ADMIN_LOGIN_PER_MINUTE,
  },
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

// Expired console sessions are refused on read; this only keeps the table small.
const purge = setInterval(() => {
  container.sessions
    .purgeExpired()
    .then((n) => n > 0 && logger.info({ purged: n }, 'expired admin sessions purged'))
    .catch((error: unknown) => logger.warn({ err: error }, 'session purge failed'));
}, 3_600_000);
purge.unref();

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  clearInterval(purge);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await container.close();
  logger.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
