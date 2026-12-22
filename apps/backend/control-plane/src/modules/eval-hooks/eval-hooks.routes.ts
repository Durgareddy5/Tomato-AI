import { CONTRACT } from '@tomato/core';
import { Router, type RequestHandler } from 'express';
import type { EvalHooksController } from './eval-hooks.controller';

/**
 * Registered only when ENABLE_EVAL_HOOKS=true. When off, the paths do not
 * exist at all and fall through to the normal 404.
 */
export function evalHooksRoutes(controller: EvalHooksController, limiter: RequestHandler): Router {
  const router = Router();
  router.post(CONTRACT.evalTeamPath, limiter, controller.createTeam);
  router.get(CONTRACT.evalProvidersPath, limiter, controller.listProviders);
  return router;
}
