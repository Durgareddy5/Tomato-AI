import { Router, type RequestHandler } from 'express';
import type { TracesController } from './traces.controller';

/** Admin routes (§10.6): auth per route, so unknown /api/* paths stay 404. */
export function tracesRoutes(controller: TracesController, requireAdmin: RequestHandler): Router {
  const router = Router();
  router.get('/traces', requireAdmin, controller.list);
  router.get('/traces/:requestId', requireAdmin, controller.get);
  return router;
}
