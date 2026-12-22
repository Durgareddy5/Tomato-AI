import type { Logger } from '@tomato/observability';
import type { ProviderRegistry } from '@tomato/providers';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { admission } from './billing/admission.middleware';
import type { LedgerFallback } from './billing/billing-session';
import type { BudgetStore } from './billing/budget-store';
import { LocalRateLimiter } from './billing/local-rate-limiter';
import { errorHandler, notFound } from './common/middlewares/error-handler';
import { requestContext } from './common/middlewares/request-context';
import { requireApiKey } from './modules/auth/auth.middleware';
import type { AuthService } from './modules/auth/auth.service';
import { ChatController } from './modules/chat/chat.controller';
import { chatRoutes } from './modules/chat/chat.routes';
import type { RoutingHeaderOptions } from './modules/chat/chat.headers';
import type { ChatService } from './modules/chat/chat.service';
import { healthRoutes, type ReadinessCheck } from './modules/health/health.routes';
import { modelsRoutes } from './modules/models/models.routes';
import './shared/types/express.d';

export interface GatewayDeps {
  logger: Logger;
  authService: AuthService;
  chatService: ChatService;
  budgetStore: BudgetStore;
  /** Replicas behind the load balancer: sizes the per-process RPM while Redis is down. */
  gatewayReplicas?: number;
  /** Writes a charge straight to the Postgres ledger when Redis is down at settle. */
  ledgerFallback?: LedgerFallback;
  routingHeaders: RoutingHeaderOptions;
  registry: ProviderRegistry;
  readinessChecks: Record<string, ReadinessCheck>;
  isShuttingDown?: () => boolean;
  trustProxyHops?: number;
}

/**
 * Builds the Express app from its dependencies. No I/O happens here, so tests
 * can build an app with fakes (in-memory keys, mock provider) and real HTTP.
 */
export function createApp(deps: GatewayDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', deps.trustProxyHops ?? 0);

  app.use(requestContext(deps.logger));
  app.use(helmet());

  app.use(healthRoutes(deps.readinessChecks, deps.isShuttingDown ?? (() => false)));

  const auth = requireApiKey(deps.authService);
  const v1 = express.Router();
  v1.use(express.json({ limit: '1mb' }));
  v1.use(
    chatRoutes(
      new ChatController(deps.chatService, deps.logger, deps.routingHeaders),
      auth,
      admission({
        store: deps.budgetStore,
        local: new LocalRateLimiter(deps.gatewayReplicas ?? 1),
        logger: deps.logger,
        ...(deps.ledgerFallback && { ledgerFallback: deps.ledgerFallback }),
      }),
    ),
  );
  v1.use(modelsRoutes(deps.registry, auth));
  app.use('/v1', v1);

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
