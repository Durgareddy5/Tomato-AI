import { Router } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import type { PromptsController } from './prompts.controller';

/** The prompt registry: members read, owners and admins add versions and move labels (§20). */
export function promptsRoutes(controller: PromptsController, access: AccessGuards): Router {
  const router = Router();
  const read = access.team('read');
  const manage = access.team('manage');
  router.get('/teams/:id/prompts', read, controller.list);
  router.post('/teams/:id/prompts', manage, controller.create);
  router.get('/teams/:id/prompts/:name', read, controller.get);
  router.post('/teams/:id/prompts/:name/versions', manage, controller.createVersion);
  router.get('/teams/:id/prompts/:name/versions/:version', read, controller.getVersion);
  router.put('/teams/:id/prompts/:name/labels/:label', manage, controller.moveLabel);
  return router;
}
