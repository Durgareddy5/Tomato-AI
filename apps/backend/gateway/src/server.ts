import { createLogger } from '@tomato/observability';
import { createApp } from './app';
import { loadGatewayEnv } from './config/env';
import { createContainer } from './container';

const env = loadGatewayEnv();
const logger = createLogger({
  service: 'gateway',
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
});
const container = createContainer(env, logger);

let shuttingDown = false;
const app = createApp({
  logger,
  authService: container.authService,
  chatService: container.chatService,
  budgetStore: container.budgetStore,
  gatewayReplicas: env.GATEWAY_REPLICAS,
  ledgerFallback: container.ledgerFallback,
  routingHeaders: container.routingHeaders,
  traces: container.traces,
  guardrails: container.guardrails,
  piiGuard: container.piiGuard,
  previewSampler: container.previewSampler,
  cache: container.cache,
  embeddings: container.embeddings,
  prompts: container.prompts,
  ...(container.shadow && { shadow: container.shadow }),
  registry: container.registry,
  readinessChecks: container.readinessChecks,
  isShuttingDown: () => shuttingDown,
  trustProxyHops: env.TRUST_PROXY_HOPS,
});

await container.start();

const server = app.listen(env.PORT, env.HOST, () => {
  logger.info(
    {
      port: env.PORT,
      providers: container.registry.names(),
      chaosHeader: env.ENABLE_CHAOS_HEADER,
    },
    'gateway listening',
  );
});
// Longer than the load balancer's idle timeout, so the LB closes idle sockets first.
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
// Time to receive the request itself; responses (long streams) are not limited by it.
server.requestTimeout = 30_000;

/**
 * Graceful shutdown: /ready turns 503 so the load balancer stops routing here,
 * the listener closes, in-flight streams get SHUTDOWN_GRACE_MS to finish,
 * then connections are closed and pools drained.
 */
async function shutdown(signal: string) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'shutting down');
  const closed = new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeIdleConnections();
  const grace = new Promise<void>((resolve) => setTimeout(resolve, env.SHUTDOWN_GRACE_MS).unref());
  await Promise.race([closed, grace]);
  server.closeAllConnections();
  await container.close();
  logger.info('shutdown complete');
  logger.flush();
  process.exit(0);
}

process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'unhandled rejection');
});
