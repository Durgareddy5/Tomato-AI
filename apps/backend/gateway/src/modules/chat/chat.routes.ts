import { Router, type RequestHandler } from 'express';
import { reportHandlerDone } from '../../billing/handler-done';
import type { ChatController } from './chat.controller';

export function chatRoutes(
  controller: ChatController,
  requireApiKey: RequestHandler,
  admission: RequestHandler,
): Router {
  const router = Router();
  router.post('/chat/completions', requireApiKey, admission, reportHandlerDone(controller.create));
  return router;
}
