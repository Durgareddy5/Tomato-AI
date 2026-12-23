import type { Queryable, Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';
import type { ProviderName } from '@tomato/providers';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { createAccess } from './common/middlewares/access';
import { errorHandler, notFound } from './common/middlewares/error-handler';
import { limitPerIp } from './common/middlewares/rate-limit';
import { requestLogger } from './common/middlewares/request-logger';
import { AnalyticsController } from './modules/analytics/analytics.controller';
import type { AnalyticsRepository } from './modules/analytics/analytics.repository';
import { analyticsRoutes } from './modules/analytics/analytics.routes';
import type { PipelineHealth } from './modules/analytics/pipeline-health';
import type { ApiKeysService } from './modules/api-keys/api-keys.service';
import { auditRoutes } from './modules/audit/audit.routes';
import { shadowRoutes } from './modules/shadow/shadow.routes';
import { authRoutes } from './modules/auth/auth.routes';
import type { AdminSessionService } from './modules/auth/session.service';
import { budgetsRoutes } from './modules/budgets/budgets.routes';
import type { BudgetsService } from './modules/budgets/budgets.service';
import { EvalHooksController } from './modules/eval-hooks/eval-hooks.controller';
import { EvalsController } from './modules/evals/evals.controller';
import { evalsRoutes } from './modules/evals/evals.routes';
import type { EvalsService } from './modules/evals/evals.service';
import { evalHooksRoutes } from './modules/eval-hooks/eval-hooks.routes';
import { healthRoutes } from './modules/health/health.routes';
import { PromptsController } from './modules/prompts/prompts.controller';
import { providersRoutes } from './modules/providers/providers.routes';
import { promptsRoutes } from './modules/prompts/prompts.routes';
import type { PromptsService } from './modules/prompts/prompts.service';
import { routingRoutes } from './modules/routing/routing.routes';
import type { RoutingService } from './modules/routing/routing.service';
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
  /** Prompt registry and evals (§11). Optional: tests of other modules leave them out. */
  prompts?: PromptsService;
  evals?: EvalsService;
  adminToken: string;
  /**
   * The admin console (§20): user sign-in with roles, and its APIs. Optional
   * so tests of other modules can leave it out; without `sessions` only the
   * admin token is accepted.
   */
  console?: {
    sessions: AdminSessionService;
    budgets: BudgetsService;
    routing: RoutingService;
    db: Queryable;
    redis: Redis;
    configuredProviders: readonly ProviderName[];
    cookieSecure: boolean;
    sessionTtlMs: number;
    loginPerMinute: number;
    /** Clock of the live provider state (tests). */
    now?: () => number;
  };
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
  const c = deps.console;
  const access = createAccess({
    adminToken: deps.adminToken,
    ...(c && { sessions: c.sessions }),
    cookieSecure: c?.cookieSecure ?? false,
    keyTeam: (keyId) => deps.apiKeys.teamOf(keyId),
  });
  if (c) {
    app.use(
      '/api',
      authRoutes(c.sessions, access, {
        secure: c.cookieSecure,
        ttlMs: c.sessionTtlMs,
        loginPerMinute: c.loginPerMinute,
      }),
    );
    app.use('/api', budgetsRoutes(c.budgets, access));
    app.use('/api', routingRoutes(c.routing, access));
    app.use('/api', auditRoutes(c.db, access));
    app.use('/api', shadowRoutes(c.db, access));
    app.use(
      '/api',
      providersRoutes(
        {
          db: c.db,
          redis: c.redis,
          configured: c.configuredProviders,
          ...(c.now && { now: c.now }),
        },
        access,
      ),
    );
  }
  app.use('/api', teamsRoutes(new TeamsController(deps.teams, deps.apiKeys), access));
  app.use('/api', analyticsRoutes(new AnalyticsController(deps.analytics, deps.pipeline), access));
  app.use('/api', tracesRoutes(new TracesController(deps.traces), access));
  if (deps.prompts) app.use('/api', promptsRoutes(new PromptsController(deps.prompts), access));
  if (deps.evals) app.use('/api', evalsRoutes(new EvalsController(deps.evals), access));

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
