import { Router, type RequestHandler } from 'express';
import type { PiiController } from './pii.controller';

/** Not metered: restoring spends no provider tokens, so there is no budget or RPM stage. */
export function piiRoutes(controller: PiiController, requireApiKey: RequestHandler): Router {
  const router = Router();
  router.post('/pii/restore', requireApiKey, controller.restore);
  return router;
}
