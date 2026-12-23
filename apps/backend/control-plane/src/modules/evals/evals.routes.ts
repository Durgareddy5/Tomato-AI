import { Router } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import type { EvalsController } from './evals.controller';

/** Datasets and eval runs: members read, owners and admins import and start runs (§20). */
export function evalsRoutes(controller: EvalsController, access: AccessGuards): Router {
  const router = Router();
  const read = access.team('read');
  const manage = access.team('manage');
  router.get('/teams/:id/datasets', read, controller.listDatasets);
  router.post('/teams/:id/datasets', manage, controller.createDataset);
  router.get('/teams/:id/datasets/:name', read, controller.getDataset);
  router.post('/teams/:id/datasets/:name/versions', manage, controller.createDatasetVersion);
  router.get('/teams/:id/datasets/:name/versions/:version', read, controller.getDatasetVersion);
  router.get('/teams/:id/evals/runs', read, controller.listRuns);
  router.post('/teams/:id/evals/runs', manage, controller.createRun);
  router.get('/teams/:id/evals/runs/:runId', read, controller.getRun);
  router.get('/teams/:id/evals/runs/:runId/results', read, controller.listResults);
  return router;
}
