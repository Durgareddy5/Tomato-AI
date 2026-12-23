import { randomBytes } from 'node:crypto';
import { CACHE_ALL_ROUTES, CONTRACT, parseRequest } from '@tomato/core';
import type { ProviderName } from '@tomato/providers';
import type { Request, Response } from 'express';
import type { TeamsService } from '../teams/teams.service';
import { evalTeamBody } from './eval-hooks.validator';

/**
 * Evaluator test hooks (§16). Response bodies are exactly the contract:
 * `{"api_key"}` and `{"providers"}`, nothing more. Extra detail (the new
 * team's id) goes in a header, where it cannot break a strict test.
 *
 * An eval team is created with the semantic cache on for every route, shared
 * across the team (a `*` rule, team scope, the team's default threshold and
 * TTL), so the evaluators' tests see it. A real team opts in per route (§9.1).
 */
export class EvalHooksController {
  constructor(
    private readonly teams: TeamsService,
    private readonly providers: readonly ProviderName[],
  ) {}

  createTeam = async (req: Request, res: Response) => {
    const body = parseRequest(evalTeamBody, req.body ?? {});
    const { team, issued } = await this.teams.createTeam(
      {
        name: `eval-${randomBytes(6).toString('hex')}`,
        rpm: body.rpm,
        budgetInr: body.budget_inr,
        blockedTopics: body.blocked_topics,
        cacheRule: { route: CACHE_ALL_ROUTES, scope: 'team', threshold: null, ttlSeconds: null },
      },
      'eval_hook',
    );
    res
      .status(201)
      .set('x-tomato-team-id', team.id)
      .json({ [CONTRACT.evalTeamResponseField]: issued.rawKey });
  };

  listProviders = (_req: Request, res: Response) => {
    res.json({ [CONTRACT.evalProvidersResponseField]: this.providers });
  };
}
