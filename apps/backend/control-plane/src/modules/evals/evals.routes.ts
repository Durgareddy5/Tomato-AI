import { Router, type RequestHandler } from 'express';
import type { EvalsController } from './evals.controller';

/** Admin routes for datasets and eval runs; auth per route, as in teams.routes.ts. */
export function evalsRoutes(controller: EvalsController, requireAdmin: RequestHandler): Router {
  const router = Router();
  router.get('/teams/:id/datasets', requireAdmin, controller.listDatasets);
  router.post('/teams/:id/datasets', requireAdmin, controller.createDataset);
  router.get('/teams/:id/datasets/:name', requireAdmin, controller.getDataset);
  router.post('/teams/:id/datasets/:name/versions', requireAdmin, controller.createDatasetVersion);
  router.get(
    '/teams/:id/datasets/:name/versions/:version',
    requireAdmin,
    controller.getDatasetVersion,
  );
  router.get('/teams/:id/evals/runs', requireAdmin, controller.listRuns);
  router.post('/teams/:id/evals/runs', requireAdmin, controller.createRun);
  router.get('/teams/:id/evals/runs/:runId', requireAdmin, controller.getRun);
  router.get('/teams/:id/evals/runs/:runId/results', requireAdmin, controller.listResults);
  return router;
}
