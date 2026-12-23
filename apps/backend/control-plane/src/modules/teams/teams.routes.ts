import { Router } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import type { TeamsController } from './teams.controller';

/**
 * Teams, keys and team policies. Access per route (§20): members read
 * their team, owners and admins change it, and creating or suspending
 * teams is for platform admins. Budgets and routing: their own modules.
 */
export function teamsRoutes(controller: TeamsController, access: AccessGuards): Router {
  const router = Router();
  const read = access.team('read');
  const manage = access.team('manage');
  // Guards per route, not router.use(): otherwise every unknown /api/* path
  // (including disabled eval hooks) would answer 401 instead of 404.
  router.get('/teams', access.signedIn, controller.list);
  router.post('/teams', access.platform, controller.create);
  router.get('/teams/:id', read, controller.get);
  router.patch('/teams/:id', access.platform, controller.update);
  router.get('/teams/:id/members', read, controller.members);

  router.get('/teams/:id/guardrails', read, controller.getGuardrails);
  router.patch('/teams/:id/guardrails', manage, controller.updateGuardrails);
  router.get('/teams/:id/cache', read, controller.getCache);
  router.patch('/teams/:id/cache', manage, controller.updateCache);
  router.put('/teams/:id/cache/rules/:route', manage, controller.putCacheRule);
  router.delete('/teams/:id/cache/rules/:route', manage, controller.deleteCacheRule);
  router.post('/teams/:id/cache/purge', manage, controller.purgeCache);

  router.post('/teams/:id/keys', manage, controller.createKey);
  router.patch('/keys/:id', access.keyTeam('manage'), controller.updateKey);
  router.post('/keys/:id/revoke', access.keyTeam('manage'), controller.revokeKey);
  return router;
}
