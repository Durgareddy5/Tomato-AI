import { Errors, parseRequest } from '@tomato/core';
import { Router, type Request, type Response } from 'express';
import type { AccessGuards } from '../../common/middlewares/access';
import { uuidParam } from '../teams/teams.validator';
import { toBudgetDto } from './budgets.dto';
import type { BudgetsService } from './budgets.service';
import { periodParam, putBudgetBody } from './budgets.validator';

const teamIdOf = (req: Request): string => {
  const parsed = uuidParam.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound('Team not found.', 'team_not_found');
  return parsed.data.id;
};

const periodOf = (req: Request) => {
  const parsed = periodParam.safeParse(req.params);
  if (!parsed.success) throw Errors.notFound('No such budget period.', 'budget_not_found');
  return parsed.data.period;
};

/**
 * GET    /api/teams/:id/budgets          limits + spent this IST day and month (members)
 * PUT    /api/teams/:id/budgets/:period  set daily or monthly limits (platform admins)
 * DELETE /api/teams/:id/budgets/:period  remove them (platform admins)
 */
export function budgetsRoutes(budgets: BudgetsService, access: AccessGuards): Router {
  const router = Router();

  router.get('/teams/:id/budgets', access.team('read'), async (req: Request, res: Response) => {
    const teamId = teamIdOf(req);
    const { budgets: list, usage } = await budgets.overview(teamId);
    res.json({
      data: list.map(toBudgetDto),
      usage: {
        daily: { spent_inr: usage.dailyInr, spent_tokens: usage.dailyTokens },
        monthly: { spent_inr: usage.monthlyInr, spent_tokens: usage.monthlyTokens },
        source: 'ledger',
      },
    });
  });

  router.put('/teams/:id/budgets/:period', access.platform, async (req: Request, res: Response) => {
    const teamId = teamIdOf(req);
    const period = periodOf(req);
    const body = parseRequest(putBudgetBody, req.body ?? {});
    const budget = await budgets.put(
      teamId,
      period,
      { limitInr: body.limit_inr, limitTokens: body.limit_tokens, warnPct: body.warn_pct },
      req.actor ?? 'unknown',
    );
    res.json({ budget: toBudgetDto(budget) });
  });

  router.delete(
    '/teams/:id/budgets/:period',
    access.platform,
    async (req: Request, res: Response) => {
      await budgets.remove(teamIdOf(req), periodOf(req), req.actor ?? 'unknown');
      res.status(204).end();
    },
  );
  return router;
}
