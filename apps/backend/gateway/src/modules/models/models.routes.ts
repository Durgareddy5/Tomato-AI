import type { ProviderRegistry } from '@tomato/providers';
import { Router, type RequestHandler } from 'express';

/** GET /v1/models: the models this gateway can route to, plus `auto`. */
export function modelsRoutes(registry: ProviderRegistry, requireApiKey: RequestHandler): Router {
  const router = Router();
  router.get('/models', requireApiKey, (_req, res) => {
    const data = [
      { id: 'auto', object: 'model', created: 0, owned_by: 'tomato' },
      ...registry.catalog.list().map((m) => ({
        id: m.id,
        object: 'model',
        created: 0,
        owned_by: m.provider,
        context_window: m.contextWindow,
        max_output_tokens: m.maxOutputTokens,
        capabilities: m.capabilities,
      })),
    ];
    res.json({ object: 'list', data });
  });
  return router;
}
