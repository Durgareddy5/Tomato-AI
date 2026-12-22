import { Router, type RequestHandler } from 'express';
import type { ChatController } from './chat.controller';

export function chatRoutes(controller: ChatController, requireApiKey: RequestHandler): Router {
  const router = Router();
  router.post('/chat/completions', requireApiKey, controller.create);
  return router;
}
