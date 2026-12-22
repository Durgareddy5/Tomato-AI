import { Router, type RequestHandler } from 'express';
import type { TeamsController } from './teams.controller';

/** Admin routes: every one requires the admin token. */
export function teamsRoutes(controller: TeamsController, requireAdmin: RequestHandler): Router {
  const router = Router();
  // Auth per route, not router.use(): otherwise every unknown /api/* path
  // (including disabled eval hooks) would answer 401 instead of 404.
  router.get('/teams', requireAdmin, controller.list);
  router.post('/teams', requireAdmin, controller.create);
  router.get('/teams/:id', requireAdmin, controller.get);
  router.patch('/teams/:id', requireAdmin, controller.update);
  router.get('/teams/:id/guardrails', requireAdmin, controller.getGuardrails);
  router.patch('/teams/:id/guardrails', requireAdmin, controller.updateGuardrails);
  router.get('/teams/:id/cache', requireAdmin, controller.getCache);
  router.patch('/teams/:id/cache', requireAdmin, controller.updateCache);
  router.put('/teams/:id/cache/rules/:route', requireAdmin, controller.putCacheRule);
  router.delete('/teams/:id/cache/rules/:route', requireAdmin, controller.deleteCacheRule);
  router.post('/teams/:id/cache/purge', requireAdmin, controller.purgeCache);
  router.post('/teams/:id/keys', requireAdmin, controller.createKey);
  router.post('/keys/:id/revoke', requireAdmin, controller.revokeKey);
  return router;
}
