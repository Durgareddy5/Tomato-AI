import { AppError, Errors, toAppError } from '@tomato/core';
import type { Logger } from '@tomato/observability';
import { ProviderError, UpstreamAbortedError } from '@tomato/providers';
import type { NextFunction, Request, Response } from 'express';
import { providerErrorToAppError } from '../errors/provider-error.mapper';

/** Errors thrown by express.json() carry a `type`. */
interface BodyParserError {
  type?: string;
  status?: number;
}

export function toClientError(error: unknown): AppError {
  if (error instanceof ProviderError) return providerErrorToAppError(error);
  const bodyError = error as BodyParserError;
  if (bodyError?.type === 'entity.parse.failed') {
    return Errors.invalidRequest('Request body is not valid JSON.', undefined, 'invalid_json');
  }
  if (bodyError?.type === 'entity.too.large') {
    return new AppError('Request body is too large.', {
      status: 413,
      type: 'invalid_request_error',
      code: 'request_too_large',
    });
  }
  if (bodyError?.type === 'encoding.unsupported' || bodyError?.type === 'charset.unsupported') {
    return Errors.invalidRequest('Unsupported request encoding.');
  }
  return toAppError(error);
}

/**
 * The single place errors become responses, in the OpenAI error envelope so
 * official SDKs raise the right exception class. Express 5 forwards rejected
 * promises from async handlers here automatically.
 */
export function errorHandler(logger: Logger) {
  return (error: unknown, req: Request, res: Response, _next: NextFunction) => {
    const ctx = req.ctx;
    if (error instanceof UpstreamAbortedError) {
      // Client is gone: there is nobody to answer.
      if (!res.writableEnded) res.end();
      return;
    }

    const appError = toClientError(error);
    if (ctx)
      ctx.outcome.errorKind =
        error instanceof ProviderError ? error.kind : (appError.code ?? appError.type);

    const level = appError.status >= 500 ? 'error' : 'warn';
    logger[level](
      {
        requestId: ctx?.requestId,
        status: appError.status,
        code: appError.code,
        err: error instanceof AppError && appError.status < 500 ? undefined : error,
        ...(error instanceof ProviderError && {
          provider: error.provider,
          providerKind: error.kind,
          providerStatus: error.status,
          upstreamBody: error.upstreamBody,
        }),
      },
      appError.message,
    );

    if (res.headersSent) {
      // A stream already started: the SSE writer reports errors in-band.
      if (!res.writableEnded) res.end();
      return;
    }
    res.status(appError.status).set(appError.headers).json(appError.toBody());
  };
}

export function notFound(req: Request, _res: Response, next: NextFunction) {
  next(Errors.notFound(`Unknown route: ${req.method} ${req.path}`, 'unknown_route'));
}
