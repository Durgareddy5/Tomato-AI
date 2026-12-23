import type { Logger } from '@tomato/observability';
import type { ProviderRegistry } from '@tomato/providers';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { admission } from './billing/admission.middleware';
import type { LedgerFallback } from './billing/billing-session';
import type { BudgetStore } from './billing/budget-store';
import { LocalRateLimiter } from './billing/local-rate-limiter';
import type { EmbeddingService } from './cache/embedding-service';
import type { SemanticCache } from './cache/semantic-cache';
import { errorHandler, notFound } from './common/middlewares/error-handler';
import { requestContext } from './common/middlewares/request-context';
import type { Guardrails } from './guardrails/guardrails';
import type { PiiGuard } from './guardrails/pii/pii-guard';
import { requireApiKey } from './modules/auth/auth.middleware';
import type { AuthService } from './modules/auth/auth.service';
import { ChatController } from './modules/chat/chat.controller';
import { chatRoutes } from './modules/chat/chat.routes';
import type { RoutingHeaderOptions } from './modules/chat/chat.headers';
import type { ChatService } from './modules/chat/chat.service';
import { healthRoutes, type ReadinessCheck } from './modules/health/health.routes';
import { modelsRoutes } from './modules/models/models.routes';
import { PiiController } from './modules/pii/pii.controller';
import { piiRoutes } from './modules/pii/pii.routes';
import type { PromptStore } from './prompts/prompt-store';
import type { ShadowDispatcher } from './shadow/shadow-dispatcher';
import type { PreviewSampler } from './tracing/preview-sampler';
import { buildTraceEvent } from './tracing/trace-builder';
import type { TraceSink } from './tracing/trace-publisher';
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
  /** Where each chat request's trace goes (§10.3); none = no tracing. */
  traces?: TraceSink;
  /** Blocked topics, PII and the JSON-schema check (§8). */
  guardrails: Guardrails;
  /** The PII vault side of the guardrails, for the restore API. */
  piiGuard: PiiGuard;
  /** Which traces keep content previews (§10.5); none = no previews. */
  previewSampler?: PreviewSampler;
  /** The semantic cache (§9); none = no caching. */
  cache?: SemanticCache;
  /** Embeddings for the cache and the topic check; none = phrase-only topics, no semantic layer. */
  embeddings?: EmbeddingService;
  /** The prompt registry's labels (§11.1); none = requests with `prompt` get 404. */
  prompts?: PromptStore;
  /** Shadow traffic (§11.3); none = off. */
  shadow?: ShadowDispatcher;
}

/**
 * Traced endpoints: every request to them, whatever its outcome (§10.1).
 * Restore-API calls are traced for the PII restore audit only.
 */
const TRACED_PATHS = new Map([
  ['/v1/chat/completions', 'chat'],
  ['/v1/pii/restore', 'pii_restore'],
] as const);

/**
 * Builds the Express app from its dependencies. No I/O happens here, so tests
 * can build an app with fakes (in-memory keys, mock provider) and real HTTP.
 */
export function createApp(deps: GatewayDeps): Express {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  app.set('trust proxy', deps.trustProxyHops ?? 0);

  const { traces, logger } = deps;
  app.use(
    requestContext(logger, {
      ...(traces && {
        onFinalized: (req, res, end) => {
          const kind = TRACED_PATHS.get(req.ctx.path as never);
          if (req.method !== 'POST' || !kind) return;
          const sampler = deps.previewSampler;
          const built = buildTraceEvent({
            ctx: req.ctx,
            auth: req.auth,
            httpStatus: res.statusCode,
            headersSent: res.headersSent,
            end,
            kind,
            ...(sampler && { keepPreviews: (event) => sampler.keep(event) }),
          });
          if (built.ok) traces.publish(built.event);
          // A bug, never the client's fault: keep the details, drop the trace.
          else
            logger.error(
              { requestId: req.ctx.requestId, issues: built.issues },
              'invalid trace dropped',
            );
        },
      }),
    }),
  );
  app.use(helmet());

  app.use(healthRoutes(deps.readinessChecks, deps.isShuttingDown ?? (() => false)));

  const auth = requireApiKey(deps.authService);
  const v1 = express.Router();
  v1.use(express.json({ limit: '1mb' }));
  v1.use(
    chatRoutes(
      new ChatController(
        deps.chatService,
        deps.logger,
        deps.routingHeaders,
        deps.guardrails,
        {
          ...(deps.cache && { cache: deps.cache }),
          ...(deps.embeddings && { embeddings: deps.embeddings }),
        },
        deps.prompts,
        deps.shadow,
      ),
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
  v1.use(piiRoutes(new PiiController(deps.piiGuard), auth));
  app.use('/v1', v1);

  app.use(notFound);
  app.use(errorHandler(deps.logger));
  return app;
}
