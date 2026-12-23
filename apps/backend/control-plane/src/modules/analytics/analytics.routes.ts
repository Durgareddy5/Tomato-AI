import { Router } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import type { AnalyticsController } from './analytics.controller';

/**
 * Analytics (§10.6), guarded per route so unknown /api/* paths stay 404.
 * Platform admins see every team; a member must filter by one of their
 * teams (`team_id`). The pipeline is platform-wide: platform admins only.
 */
export function analyticsRoutes(controller: AnalyticsController, access: AccessGuards): Router {
  const router = Router();
  router.get('/analytics/metrics', access.teamQuery, controller.metrics);
  router.get('/analytics/timeseries', access.teamQuery, controller.timeseries);
  router.get('/analytics/spend', access.teamQuery, controller.spend);
  router.get('/analytics/providers', access.teamQuery, controller.providers);
  router.get('/analytics/pipeline', access.platform, controller.pipelineHealth);
  return router;
}
