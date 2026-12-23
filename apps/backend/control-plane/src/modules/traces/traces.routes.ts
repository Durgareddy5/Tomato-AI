import { Router } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import type { TracesController } from './traces.controller';

/**
 * Trace drill-down (§10.6), guarded per route. A member lists their team's
 * traces (`team_id` required) and opens a trace only of their teams (the
 * controller checks the trace's team).
 */
export function tracesRoutes(controller: TracesController, access: AccessGuards): Router {
  const router = Router();
  router.get('/traces', access.teamQuery, controller.list);
  router.get('/traces/:requestId', access.signedIn, controller.get);
  router.get('/sessions', access.teamQuery, controller.sessions);
  // The team is required for everyone (a session id is unique only per team): checked in the handler.
  router.get('/sessions/:sessionId', access.signedIn, controller.session);
  return router;
}
