import { Errors, parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import type { ApiKeysService } from '../api-keys/api-keys.service';
import { toApiKeyDto } from '../api-keys/api-keys.types';
import type { TeamsService } from './teams.service';
import { toTeamDto } from './teams.types';
import { createKeyBody, createTeamBody, updateTeamBody, uuidParam } from './teams.validator';

/**
 * Admin API for teams and keys. An invalid id is a 404, never a database
 * error: ids are validated before they reach SQL.
 */
export class TeamsController {
  constructor(
    private readonly teams: TeamsService,
    private readonly apiKeys: ApiKeysService,
  ) {}

  list = async (_req: Request, res: Response) => {
    res.json({ data: (await this.teams.list()).map(toTeamDto) });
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
      budgets: budgets.map((b) => ({
        period: b.period,
        limit_inr: b.limitInr,
        warn_pct: b.warnPct,
      })),
      blocked_topics: blockedTopics,
    });
  };

  update = async (req: Request, res: Response) => {
    const body = parseRequest(updateTeamBody, req.body ?? {});
    res.json({ team: toTeamDto(await this.teams.setStatus(idOf(req), body.status, actorOf(req))) });
  };

  createKey = async (req: Request, res: Response) => {
    const body = parseRequest(createKeyBody, req.body ?? {});
    const issued = await this.apiKeys.issue(idOf(req), body, actorOf(req));
    res.status(201).json({ api_key: issued.rawKey, key: toApiKeyDto(issued.key) });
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

function actorOf(req: Request): string {
  return req.actor ?? 'unknown';
}
