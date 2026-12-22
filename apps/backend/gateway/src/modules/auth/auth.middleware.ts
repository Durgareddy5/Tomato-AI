import type { NextFunction, Request, Response } from 'express';
import type { AuthService } from './auth.service';

export function requireApiKey(auth: AuthService) {
  return async (req: Request, _res: Response, next: NextFunction) => {
    const started = performance.now();
    req.auth = await auth.authenticate(req.get('authorization'));
    req.ctx.timings.auth = performance.now() - started;
    next();
  };
}
