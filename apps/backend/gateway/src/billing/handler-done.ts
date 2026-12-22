import type { Request, Response } from 'express';

/**
 * Wraps a route handler so the request's BillingSession learns when the
 * handler is over, whether it returned or threw (the error still goes on to
 * the error handler). Settle waits for this AND the end of the response.
 */
export function reportHandlerDone(handler: (req: Request, res: Response) => Promise<void>) {
  return async (req: Request, res: Response): Promise<void> => {
    try {
      await handler(req, res);
    } finally {
      req.ctx.billing?.handlerDone();
    }
  };
}
