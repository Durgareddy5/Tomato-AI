import { Errors, bodyParserErrorToAppError, toAppError } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import type { NextFunction, Request, Response } from 'express';

/** Same OpenAI-style error envelope as the gateway, so clients parse one format. */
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
