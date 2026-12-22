import { newRequestId } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { NextFunction, Request, Response } from 'express';

/** Request id + one structured log line per request (never the body). */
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
          actor: req.actor,
          durationMs: Math.round(performance.now() - started),
        },
        'request completed',
      );
    });
    next();
  };
}
