import { Errors, bodyParserErrorToAppError, newRequestId, toAppError } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import { Router, type NextFunction, type Request, type Response } from 'express';

/**
 * HTTP plumbing of the refund agent, the same conventions as the other
 * services: a request id per request, one log line per request (never the
 * body: chat text is customer data), and the OpenAI-style error envelope.
 */
export function requestLogger(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction) => {
    const started = performance.now();
    req.requestId = newRequestId();
    res.setHeader('x-tomato-request-id', req.requestId);
    res.once('finish', () => {
      logger.info(
        {
          requestId: req.requestId,
          method: req.method,
          path: req.path,
          status: res.statusCode,
          customerId: req.customer?.id,
          durationMs: Math.round(performance.now() - started),
        },
        'request completed',
      );
    });
    next();
  };
}

export function errorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const appError = bodyParserErrorToAppError(error) ?? toAppError(error);
    const level = appError.status >= 500 ? 'error' : 'warn';
    logger[level](
      {
        requestId: req.requestId,
        status: appError.status,
        code: appError.code,
        ...(level === 'error' && { err: error }),
      },
      appError.message,
    );
    if (res.headersSent) return void res.end();
    res.status(appError.status).set(appError.headers).json(appError.toBody());
  };
}

export function notFound(req: Request, _res: Response, next: NextFunction) {
  next(Errors.notFound(`Unknown route: ${req.method} ${req.path}`, 'unknown_route'));
}

export function healthRoutes(checks: Record<string, () => Promise<unknown>>): Router {
  const router = Router();
  router.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
  router.get('/ready', async (_req, res) => {
    const results = await Promise.all(
      Object.entries(checks).map(async ([name, check]) => {
        try {
          await check();
          return [name, 'ok'] as const;
        } catch {
          return [name, 'fail'] as const;
        }
      }),
    );
    const ok = results.every(([, r]) => r === 'ok');
    res
      .status(ok ? 200 : 503)
      .json({ status: ok ? 'ready' : 'not_ready', checks: Object.fromEntries(results) });
  });
  return router;
}
