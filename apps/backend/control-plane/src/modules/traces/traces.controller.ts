import { Errors, parseRequest } from '@tomato/core';
import type { Request, Response } from 'express';
import { decodeCursor, encodeCursor, windowRange } from '../analytics/analytics.model';
import {
  requestIdParam,
  sessionIdParam,
  sessionQuery,
  sessionsQuery,
  tracesQuery,
} from '../analytics/analytics.validator';
import { assertTeam, principalOf } from '../../common/middlewares/access';
import { isPlatformAdmin, teamAccess } from '../auth/auth.model';
import type { TracesRepository } from './traces.repository';

const DAY_MS = 86_400_000;
/** Traces are kept 30 days; a range a little wider covers them all. */
const MAX_RANGE_MS = 31 * DAY_MS;

/** Trace drill-down (§10.6). Access: traces.routes.ts. */
export class TracesController {
  constructor(
    private readonly repo: TracesRepository,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * GET /api/traces: newest first, `limit` per page, `next_cursor` for the
   * next page (null on the last). The range is from/to, or a window, or
   * by default the last 24 h; looking up a trace or session id searches
   * the whole retention unless a range is given.
   */
  list = async (req: Request, res: Response) => {
    const q = parseRequest(tracesQuery, req.query);
    const nowMs = this.now();
    let from: Date;
    let to: Date;
    if (q.window) {
      ({ from, to } = windowRange(q.window, nowMs));
    } else {
      to = q.to ? new Date(q.to) : new Date(nowMs);
      const lookback = q.trace_id || q.session_id ? MAX_RANGE_MS : DAY_MS;
      from = q.from ? new Date(q.from) : new Date(to.getTime() - lookback);
    }
    if (from >= to) throw Errors.invalidRequest('from: must be before to.', 'from');
    if (to.getTime() - from.getTime() > MAX_RANGE_MS) {
      throw Errors.invalidRequest('from: at most 31 days (traces are kept 30).', 'from');
    }

    const { rows, more } = await this.repo.list({
      from,
      to,
      limit: q.limit,
      ...(q.team_id && { teamId: q.team_id }),
      ...(q.status && { status: q.status }),
      ...(q.provider && { provider: q.provider }),
      ...(q.model && { model: q.model }),
      ...(q.route && { route: q.route }),
      ...(q.session_id && { sessionId: q.session_id }),
      ...(q.trace_id && { traceId: q.trace_id }),
      ...(q.min_latency_ms !== undefined && { minLatencyMs: q.min_latency_ms }),
      ...(q.cursor && { cursor: decodeCursor(q.cursor) }),
    });
    const last = rows.at(-1);
    res.json({
      range: { from: from.toISOString(), to: to.toISOString() },
      data: rows,
      next_cursor:
        more && last
          ? encodeCursor({ createdAt: last.created_at, requestId: last.request_id })
          : null,
    });
  };

  /** GET /api/sessions: conversations, most recently active first. */
  sessions = async (req: Request, res: Response) => {
    const q = parseRequest(sessionsQuery, req.query);
    const { from, to } = windowRange(q.window, this.now());
    const { rows, more } = await this.repo.sessions({
      from,
      to,
      limit: q.limit,
      ...(q.team_id && { teamId: q.team_id }),
      ...(q.route && { route: q.route }),
      ...(q.cursor && { cursor: decodeCursor(q.cursor) }),
    });
    const last = rows.at(-1);
    res.json({
      range: { from: from.toISOString(), to: to.toISOString() },
      data: rows,
      next_cursor:
        more && last ? encodeCursor({ createdAt: last.last_at, requestId: last.session_id }) : null,
    });
  };

  /** GET /api/sessions/:sessionId?team_id=: one conversation's requests and spans, in order. */
  session = async (req: Request, res: Response) => {
    const id = sessionIdParam.safeParse(req.params);
    if (!id.success) throw Errors.notFound('No such conversation.', 'session_not_found');
    const q = parseRequest(sessionQuery, req.query);
    assertTeam(principalOf(req), q.team_id, 'read');
    const to = new Date(this.now());
    const found = await this.repo.session(
      q.team_id,
      id.data.sessionId,
      new Date(to.getTime() - MAX_RANGE_MS),
      to,
    );
    if (found.requests.length === 0) {
      throw Errors.notFound('No such conversation.', 'session_not_found');
    }
    res.json({ session_id: id.data.sessionId, team_id: q.team_id, ...found });
  };

  /** GET /api/traces/:requestId: the request, its attempts, and the rest of its trace. */
  get = async (req: Request, res: Response) => {
    const parsed = requestIdParam.safeParse(req.params);
    if (!parsed.success) throw Errors.notFound('No trace with this request id.', 'trace_not_found');
    const found = await this.repo.detail(parsed.data.requestId);
    const p = principalOf(req);
    const teamId = found?.trace.team_id;
    // A member opens only traces of their teams; anything else looks absent,
    // so a request id reveals nothing about other teams.
    const visible =
      found && (isPlatformAdmin(p) || (typeof teamId === 'string' && teamAccess(p, teamId)));
    if (!found || !visible) {
      throw Errors.notFound('No trace with this request id.', 'trace_not_found');
    }
    res.json({
      trace: found.trace,
      attempts: found.attempts,
      // The waterfall: every request of the same trace (an agent's calls) and its spans.
      // A trace id is chosen by the caller (traceparent), so it could join requests of
      // several teams: a member sees only their team's.
      trace_requests: isPlatformAdmin(p)
        ? found.requests
        : found.requests.filter((r) => r['team_id'] === teamId),
      spans: found.spans,
    });
  };
}
