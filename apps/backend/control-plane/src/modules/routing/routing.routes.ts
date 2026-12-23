import { Errors, parseRequest } from '@tomato/core';
import { Router, type Request, type Response } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import { uuidParam } from '../teams/teams.validator';
import { toRoutingDto } from './routing.dto';
import type { RoutingService } from './routing.service';
import { putRoutingBody, routingRouteParam } from './routing.validator';

const teamIdOf = (req: Request): string => {
  const parsed = uuidParam.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound('Team not found.', 'team_not_found');
  return parsed.data.id;
};

/** No route segment = the team's default; a route outside the pattern cannot exist (404). */
const routeOf = (req: Request): string | null => {
  if (req.params['route'] === undefined) return null;
  const parsed = routingRouteParam.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound();
  return parsed.data.route;
};

/**
 * GET    /api/teams/:id/routing          the team's policies + the platform default
 * PUT    /api/teams/:id/routing[/:route] set the default (or one route's) policy
 * DELETE /api/teams/:id/routing[/:route] remove it: the next policy in the lookup applies
 * Members read; owners and admins change (§20).
 */
export function routingRoutes(routing: RoutingService, access: AccessGuards): Router {
  const router = Router();
  const read = access.team('read');
  const manage = access.team('manage');

  router.get('/teams/:id/routing', read, async (req: Request, res: Response) => {
    res.json({ data: (await routing.forTeam(teamIdOf(req))).map(toRoutingDto) });
  });

  const put = async (req: Request, res: Response) => {
    const teamId = teamIdOf(req);
    const route = routeOf(req);
    const body = parseRequest(putRoutingBody, req.body ?? {});
    const policy = await routing.put(
      {
        teamId,
        route,
        strategy: body.strategy,
        timeoutMs: body.timeout_ms,
        entries: body.entries,
        shadow: body.shadow,
      },
      req.actor ?? 'unknown',
    );
    res.json({ policy: toRoutingDto(policy) });
  };
  router.put('/teams/:id/routing', manage, put);
  router.put('/teams/:id/routing/:route', manage, put);

  const remove = async (req: Request, res: Response) => {
    await routing.remove(teamIdOf(req), routeOf(req), req.actor ?? 'unknown');
    res.status(204).end();
  };
  router.delete('/teams/:id/routing', manage, remove);
  router.delete('/teams/:id/routing/:route', manage, remove);
  return router;
}
