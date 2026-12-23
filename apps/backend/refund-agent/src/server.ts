import { createLogger } from '@tomato/observability';
import { createApp } from './app';
import { loadRefundAgentEnv } from './config/env';
import { createContainer } from './container';

const env = loadRefundAgentEnv();
const logger = createLogger({
  service: 'refund-agent',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});
const container = createContainer(env, logger);

const app = createApp({
  logger,
  sessions: container.sessions,
  chat: container.chat,
  cookie: container.cookie,
  loginPerMinute: env.REFUND_LOGIN_PER_MINUTE,
  readinessChecks: container.readinessChecks,
  trustProxyHops: env.TRUST_PROXY_HOPS,
});

const server = app.listen(env.REFUND_AGENT_PORT, env.HOST, () => {
  logger.info(
    {
      port: env.REFUND_AGENT_PORT,
      gateway: env.GATEWAY_URL,
      prompt: `${env.REFUND_AGENT_PROMPT}@${env.REFUND_AGENT_PROMPT_LABEL}`,
      model: env.REFUND_AGENT_MODEL,
    },
    'refund agent listening',
  );
});

// Expired sign-in sessions are deleted hourly (they are already refused at sign-in time).
const purge = setInterval(() => {
  container.sessions
    .purgeExpired()
    .catch((error: unknown) => logger.warn({ err: error }, 'session purge failed'));
}, 3_600_000);
purge.unref();

async function shutdown(signal: string) {
  logger.info({ signal }, 'shutting down');
  clearInterval(purge);
  // In-flight turns finish (server.close waits for open requests) and free
  // their conversations; a turn cut off by a hard kill frees it when its
  // busy mark expires.
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await container.close();
  logger.flush();
  process.exit(0);
}
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
