import { Errors, parseRequest } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AccessGuards } from '../../common/middlewares/access';
import { WINDOW_NAMES, windowDto, windowRange } from '../analytics/analytics.model';
import { teamsRepository } from '../teams/teams.repository';
import { uuidParam } from '../teams/teams.validator';

const shadowQuery = z.object({
  window: z.enum(WINDOW_NAMES).default('24h'),
  route: z.string().trim().min(1).max(64).optional(),
});

interface SummaryRow {
  route: string | null;
  candidate_provider: string;
  candidate_model: string;
  n: string;
  errors: string;
  agreement_avg: number | null;
  agreement_p50: number | null;
  served_latency_avg: number | null;
  latency_avg: number | null;
  latency_p95: number | null;
  served_cost_inr: string | null;
  cost_inr: string | null;
  served_models: string[];
}

const num = (v: string | number | null) => (v === null ? null : Number(v));
const round = (v: number | null, d = 4) => (v === null ? null : Math.round(v * 10 ** d) / 10 ** d);

/**
 * GET /api/teams/:id/shadow?window&route: how each shadow candidate did
 * against the answers the team was actually served (§11.3), per route and
 * candidate, plus the latest calls. Members of the team; the cost shown is
 * the platform's (shadow traffic never touches the team's budget).
 */
export function shadowRoutes(db: Queryable, access: AccessGuards): Router {
  const router = Router();

  router.get('/teams/:id/shadow', access.team('read'), async (req: Request, res: Response) => {
    const parsed = uuidParam.safeParse(req.params);
    if (!parsed.success) throw Errors.notFound('Team not found.', 'team_not_found');
    const teamId = parsed.data.id;
    if (!(await teamsRepository.findById(db, teamId))) {
      throw Errors.notFound('Team not found.', 'team_not_found');
    }
    const q = parseRequest(shadowQuery, req.query);
    const range = windowRange(q.window, Date.now());
    const params = [teamId, range.from, range.to, q.route ?? null];
    const where = `team_id = $1 AND created_at >= $2 AND created_at <= $3
                   AND ($4::text IS NULL OR route = $4)`;

    const summary = await db.query<SummaryRow>(
      `SELECT route, candidate_provider, candidate_model,
              count(*) AS n,
              count(*) FILTER (WHERE status = 'error') AS errors,
              avg(agreement) AS agreement_avg,
              percentile_cont(0.5) WITHIN GROUP (ORDER BY agreement) AS agreement_p50,
              avg(served_latency_ms) FILTER (WHERE status = 'ok') AS served_latency_avg,
              avg(latency_ms) FILTER (WHERE status = 'ok') AS latency_avg,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)
                FILTER (WHERE status = 'ok') AS latency_p95,
              sum(served_cost_inr) FILTER (WHERE status = 'ok')::text AS served_cost_inr,
              sum(cost_inr)::text AS cost_inr,
              array_agg(DISTINCT served_model ORDER BY served_model) AS served_models
         FROM platform.shadow_results
        WHERE ${where}
        GROUP BY route, candidate_provider, candidate_model
        ORDER BY count(*) DESC, route NULLS FIRST, candidate_model`,
      params,
    );
    const recent = await db.query(
      `SELECT request_id, route, served_provider, served_model, served_latency_ms,
              candidate_provider, candidate_model, status, error, latency_ms,
              cost_inr::text AS cost_inr, agreement, agreement_kind,
              served_preview, candidate_preview, created_at
         FROM platform.shadow_results
        WHERE ${where}
        ORDER BY created_at DESC
        LIMIT 50`,
      params,
    );

    res.json({
      window: windowDto(range),
      data: summary.rows.map((r) => {
        const n = Number(r.n);
        const errors = Number(r.errors);
        return {
          route: r.route,
          candidate: { provider: r.candidate_provider, model: r.candidate_model },
          served_models: r.served_models,
          n,
          errors,
          error_rate: n > 0 ? round(errors / n) : null,
          agreement: { avg: round(num(r.agreement_avg)), p50: round(num(r.agreement_p50)) },
          latency_ms: {
            served_avg: round(num(r.served_latency_avg), 1),
            candidate_avg: round(num(r.latency_avg), 1),
            candidate_p95: round(num(r.latency_p95), 1),
          },
          // Over the calls that answered, so the two are comparable.
          cost_inr: { served: r.served_cost_inr, candidate: r.cost_inr },
        };
      }),
      recent: recent.rows,
    });
  });

  return router;
}
