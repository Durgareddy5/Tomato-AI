import type { Logger } from '@tomato/observability';
import type { ProviderName } from '@tomato/providers';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { requireAdmin } from './common/middlewares/admin-auth';
import { errorHandler, notFound } from './common/middlewares/error-handler';
import { limitPerIp } from './common/middlewares/rate-limit';
import { requestLogger } from './common/middlewares/request-logger';
import { AnalyticsController } from './modules/analytics/analytics.controller';
import type { AnalyticsRepository } from './modules/analytics/analytics.repository';
import { analyticsRoutes } from './modules/analytics/analytics.routes';
import type { PipelineHealth } from './modules/analytics/pipeline-health';
import type { ApiKeysService } from './modules/api-keys/api-keys.service';
import { EvalHooksController } from './modules/eval-hooks/eval-hooks.controller';
import { evalHooksRoutes } from './modules/eval-hooks/eval-hooks.routes';
import { healthRoutes } from './modules/health/health.routes';
import { TeamsController } from './modules/teams/teams.controller';
import { teamsRoutes } from './modules/teams/teams.routes';
import type { TeamsService } from './modules/teams/teams.service';
import { TracesController } from './modules/traces/traces.controller';
import type { TracesRepository } from './modules/traces/traces.repository';
import { tracesRoutes } from './modules/traces/traces.routes';
import './shared/types/express.d';

export interface ControlPlaneDeps {
  logger: Logger;
  teams: TeamsService;
  apiKeys: ApiKeysService;
  /** Read side of observability (§10.6). */
  analytics: AnalyticsRepository;
  traces: TracesRepository;
  pipeline: PipelineHealth;
  adminToken: string;
  evalHooks: { enabled: boolean; perMinute: number; providers: readonly ProviderName[] };
  readinessChecks: Record<string, () => Promise<unknown>>;
  trustProxyHops?: number;
}

export function createApp(deps: ControlPlaneDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', deps.trustProxyHops ?? 0);

  app.use(requestLogger(deps.logger));
  app.use(helmet());
  app.use(healthRoutes(deps.readinessChecks));
  app.use(express.json({ limit: '256kb' }));

  if (deps.evalHooks.enabled) {
    const controller = new EvalHooksController(deps.teams, deps.evalHooks.providers);
    app.use(evalHooksRoutes(controller, limitPerIp(deps.evalHooks.perMinute)));
  }
  const admin = requireAdmin(deps.adminToken);
  app.use('/api', teamsRoutes(new TeamsController(deps.teams, deps.apiKeys), admin));
  app.use('/api', analyticsRoutes(new AnalyticsController(deps.analytics, deps.pipeline), admin));
  app.use('/api', tracesRoutes(new TracesController(deps.traces), admin));

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
