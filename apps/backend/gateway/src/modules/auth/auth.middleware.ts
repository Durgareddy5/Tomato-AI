import type { NextFunction, Request, Response } from 'express';
import { presentedKeyPrefix, type AuthService } from './auth.service';

export function requireApiKey(auth: AuthService) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const started = performance.now();
    try {
      req.auth = await auth.authenticate(req.get('authorization'));
    } catch (error) {
      const prefix = presentedKeyPrefix(req.get('authorization'));
      if (prefix) req.ctx.outcome.presentedKeyPrefix = prefix;
      throw error;
    } finally {
      req.ctx.timings.auth = performance.now() - started;
    }
    next();
  };
}
