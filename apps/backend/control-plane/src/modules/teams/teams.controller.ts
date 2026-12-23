import { Errors, parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import type { ApiKeysService } from '../api-keys/api-keys.service';
import { toApiKeyDto } from '../api-keys/api-keys.dto';
import {
  cacheRouteParam,
  putCacheRuleBody,
  updateCacheBody,
  updateGuardrailsBody,
} from '../policies/policies.validator';
import { toCacheDto, toGuardrailsDto, type TeamsService } from './teams.service';
import { toBudgetDto } from '../budgets/budgets.dto';
import { toTeamDto } from './teams.dto';
import { principalOf } from '../../common/middlewares/access';
import { isPlatformAdmin, teamAccess } from '../auth/auth.model';
import {
  createKeyBody,
  createTeamBody,
  updateKeyBody,
  updateTeamBody,
  uuidParam,
} from './teams.validator';

/**
 * Teams and keys (access per route: teams.routes.ts). An invalid id is a 404, never a database
 * error: ids are validated before they reach SQL.
 */
export class TeamsController {
  constructor(
    private readonly teams: TeamsService,
    private readonly apiKeys: ApiKeysService,
  ) {}

  /** Platform admins see every team; a member sees their own teams. */
  list = async (req: Request, res: Response) => {
    const p = principalOf(req);
    const all = await this.teams.list();
    const visible = isPlatformAdmin(p) ? all : all.filter((t) => teamAccess(p, t.id));
    res.json({ data: visible.map(toTeamDto) });
  };

  members = async (req: Request, res: Response) => {
    const rows = await this.teams.members(idOf(req));
    res.json({
      data: rows.map((m) => ({
        user_id: m.user_id,
        email: m.email,
        name: m.name,
        role: m.role,
        last_login_at: m.last_login_at?.toISOString() ?? null,
      })),
    });
  };

  create = async (req: Request, res: Response) => {
    const body = parseRequest(createTeamBody, req.body ?? {});
    const { team, issued } = await this.teams.createTeam({ name: body.name }, actorOf(req));
    res
      .status(201)
      .json({ team: toTeamDto(team), api_key: issued.rawKey, key: toApiKeyDto(issued.key) });
  };

  get = async (req: Request, res: Response) => {
    const { team, keys, budgets, blockedTopics } = await this.teams.get(idOf(req));
    res.json({
      team: toTeamDto(team),
      keys: keys.map(toApiKeyDto),
      budgets: budgets.map(toBudgetDto),
      blocked_topics: blockedTopics,
    });
  };

  update = async (req: Request, res: Response) => {
    const body = parseRequest(updateTeamBody, req.body ?? {});
    res.json({ team: toTeamDto(await this.teams.setStatus(idOf(req), body.status, actorOf(req))) });
  };

  getGuardrails = async (req: Request, res: Response) => {
    res.json(toGuardrailsDto(await this.teams.getGuardrails(idOf(req))));
  };

  updateGuardrails = async (req: Request, res: Response) => {
    const id = idOf(req);
    const body = parseRequest(updateGuardrailsBody, req.body ?? {});
    const updated = await this.teams.updateGuardrails(
      id,
      {
        ...(body.pii_mode !== undefined && { piiMode: body.pii_mode }),
        ...(body.pii_ttl_s !== undefined && { piiTtlSeconds: body.pii_ttl_s }),
        ...(body.store_prompts !== undefined && { storePrompts: body.store_prompts }),
        ...(body.blocked_topics !== undefined && { blockedTopics: body.blocked_topics }),
      },
      actorOf(req),
    );
    res.json(toGuardrailsDto(updated));
  };

  getCache = async (req: Request, res: Response) => {
    res.json(toCacheDto(await this.teams.getCache(idOf(req))));
  };

  updateCache = async (req: Request, res: Response) => {
    const id = idOf(req);
    const body = parseRequest(updateCacheBody, req.body ?? {});
    const updated = await this.teams.updateCache(
      id,
      {
        ...(body.enabled !== undefined && { enabled: body.enabled }),
        ...(body.threshold !== undefined && { defaultThreshold: body.threshold }),
        ...(body.ttl_s !== undefined && { defaultTtlSeconds: body.ttl_s }),
      },
      actorOf(req),
    );
    res.json(toCacheDto(updated));
  };

  putCacheRule = async (req: Request, res: Response) => {
    const id = idOf(req);
    const route = routeOf(req);
    const body = parseRequest(putCacheRuleBody, req.body ?? {});
    const updated = await this.teams.putCacheRule(
      id,
      {
        route,
        scope: body.scope,
        threshold: body.threshold ?? null,
        ttlSeconds: body.ttl_s ?? null,
      },
      actorOf(req),
    );
    res.json(toCacheDto(updated));
  };

  deleteCacheRule = async (req: Request, res: Response) => {
    const id = idOf(req);
    res.json(toCacheDto(await this.teams.deleteCacheRule(id, routeOf(req), actorOf(req))));
  };

  purgeCache = async (req: Request, res: Response) => {
    res.json(await this.teams.purgeCache(idOf(req), actorOf(req)));
  };

  createKey = async (req: Request, res: Response) => {
    const body = parseRequest(createKeyBody, req.body ?? {});
    const issued = await this.apiKeys.issue(idOf(req), body, actorOf(req));
    res.status(201).json({ api_key: issued.rawKey, key: toApiKeyDto(issued.key) });
  };

  updateKey = async (req: Request, res: Response) => {
    const body = parseRequest(updateKeyBody, req.body ?? {});
    res.json({ key: toApiKeyDto(await this.apiKeys.update(idOf(req), body, actorOf(req))) });
  };

  revokeKey = async (req: Request, res: Response) => {
    res.json({ key: toApiKeyDto(await this.apiKeys.revoke(idOf(req), actorOf(req))) });
  };
}

function idOf(req: Request): string {
  const parsed = uuidParam.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound();
  return parsed.data.id;
}

/** A route outside the pattern can have no rule: 404, like an invalid id. */
function routeOf(req: Request): string {
  const parsed = cacheRouteParam.safeParse({ route: req.params['route'] });
  if (!parsed.success) throw Errors.notFound();
  return parsed.data.route;
}

function actorOf(req: Request): string {
  return req.actor ?? 'unknown';
}
