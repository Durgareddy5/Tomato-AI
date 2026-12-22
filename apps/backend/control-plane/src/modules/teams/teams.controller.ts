import { Errors, parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import type { ApiKeysService } from '../api-keys/api-keys.service';
import { toApiKeyDto } from '../api-keys/api-keys.dto';
import { updateGuardrailsBody } from '../policies/policies.validator';
import { toGuardrailsDto, type TeamsService } from './teams.service';
import { toBudgetDto } from '../budgets/budgets.dto';
import { toTeamDto } from './teams.dto';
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
