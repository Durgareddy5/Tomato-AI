import type { Logger } from '@tomato/observability';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { errorHandler, healthRoutes, notFound, requestLogger } from './common/http';
import { authRoutes, requireCustomer } from './modules/auth/auth.routes';
import type { SessionService } from './modules/auth/session.service';
import { chatRoutes } from './modules/chat/chat.routes';
import type { ChatService } from './modules/chat/chat.service';
import './shared/types/express.d';

export interface RefundAgentAppDeps {
  logger: Logger;
  sessions: SessionService;
  chat: ChatService;
  cookie: { secure: boolean; ttlMs: number };
  loginPerMinute: number;
  readinessChecks: Record<string, () => Promise<unknown>>;
  trustProxyHops?: number;
}

export function createApp(deps: RefundAgentAppDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', deps.trustProxyHops ?? 0);

  app.use(requestLogger(deps.logger));
  app.use(helmet());
  app.use(healthRoutes(deps.readinessChecks));
  app.use(express.json({ limit: '16kb' }));

  const signedIn = requireCustomer(deps.sessions, deps.cookie);
  app.use(
    '/api',
    authRoutes(deps.sessions, { ...deps.cookie, loginPerMinute: deps.loginPerMinute }),
  );
  app.use('/api', chatRoutes(deps.chat, signedIn, deps.logger));

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
