import { Router, type RequestHandler } from 'express';
import type { ChatController } from './chat.controller';

export function chatRoutes(
  controller: ChatController,
  requireApiKey: RequestHandler,
  admission: RequestHandler,
): Router {
  const router = Router();
  router.post('/chat/completions', requireApiKey, admission, controller.create);
  return router;
}
