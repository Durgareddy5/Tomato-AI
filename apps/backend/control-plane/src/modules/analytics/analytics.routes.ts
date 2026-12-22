import { Router, type RequestHandler } from 'express';
import type { AnalyticsController } from './analytics.controller';

/** Admin routes (§10.6): auth per route, so unknown /api/* paths stay 404. */
export function analyticsRoutes(
  controller: AnalyticsController,
  requireAdmin: RequestHandler,
): Router {
  const router = Router();
  router.get('/analytics/metrics', requireAdmin, controller.metrics);
  router.get('/analytics/timeseries', requireAdmin, controller.timeseries);
  router.get('/analytics/spend', requireAdmin, controller.spend);
  router.get('/analytics/providers', requireAdmin, controller.providers);
  router.get('/analytics/pipeline', requireAdmin, controller.pipelineHealth);
  return router;
}
