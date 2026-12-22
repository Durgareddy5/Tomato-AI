import { Router, type RequestHandler } from 'express';
import type { PromptsController } from './prompts.controller';

/** Admin routes of the prompt registry; auth per route, as in teams.routes.ts. */
export function promptsRoutes(controller: PromptsController, requireAdmin: RequestHandler): Router {
  const router = Router();
  router.get('/teams/:id/prompts', requireAdmin, controller.list);
  router.post('/teams/:id/prompts', requireAdmin, controller.create);
  router.get('/teams/:id/prompts/:name', requireAdmin, controller.get);
  router.post('/teams/:id/prompts/:name/versions', requireAdmin, controller.createVersion);
  router.get('/teams/:id/prompts/:name/versions/:version', requireAdmin, controller.getVersion);
  router.put('/teams/:id/prompts/:name/labels/:label', requireAdmin, controller.moveLabel);
  return router;
}
