import { Errors, parseRequest } from '@tomato/core';
import type { Queryable } from '@tomato/db';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { assertPlatformAdmin, assertTeam, principalOf } from '../../common/middlewares/access';
import type { AccessGuards } from '../../common/middlewares/access';
import { Params } from '../analytics/analytics.repository';

const auditQuery = z
  .object({
    team_id: z.uuid().optional(),
    /** e.g. api_key.revoke, or a prefix ending in "." (api_key.) for a family of actions. */
    action: z
      .string()
      .regex(/^[a-z_]+(\.[a-z_]+)*\.?$/)
      .max(64)
      .optional(),
    limit: z.coerce.number().int().min(1).max(200).default(50),
    cursor: z.string().min(1).max(512).optional(),
  })
  .strict();

const encodeAuditCursor = (atUs: string, id: string): string =>
  Buffer.from(JSON.stringify([atUs, id])).toString('base64url');

const cursorShape = z.tuple([z.string().regex(/^\d{1,19}$/), z.uuid()]);

function decodeAuditCursor(text: string): { atUs: string; id: string } {
  try {
    const parsed = cursorShape.safeParse(
      JSON.parse(Buffer.from(text, 'base64url').toString('utf8')),
    );
    if (parsed.success) return { atUs: parsed.data[0], id: parsed.data[1] };
  } catch {
    // fall through
  }
  throw Errors.invalidRequest('cursor: not a cursor of this list.', 'cursor');
}

interface AuditRow {
  id: string;
  at: Date;
  at_us: string;
  actor: string;
  actor_name: string | null;
  actor_email: string | null;
  team_id: string | null;
  team_name: string | null;
  action: string;
  entity: string;
  entity_id: string | null;
  before: unknown;
  after: unknown;
}

/**
 * GET /api/audit: every administrative change, newest first (append-only
 * table, §13.3). With `team_id`: that team's changes, for its members.
 * Without: the whole platform's, for platform admins. Keyset pages on
 * (at, id), so entries written meanwhile are never skipped or repeated.
 */
export function auditRoutes(db: Queryable, access: AccessGuards): Router {
  const router = Router();
  router.get('/audit', access.signedIn, async (req: Request, res: Response) => {
    const q = parseRequest(auditQuery, req.query);
    const p = principalOf(req);
    if (q.team_id) assertTeam(p, q.team_id, 'read');
    else assertPlatformAdmin(p);

    const params = new Params();
    const where: string[] = [];
    if (q.team_id) where.push(`a.team_id = ${params.add(q.team_id)}`);
    if (q.action) {
      where.push(
        q.action.endsWith('.')
          ? `starts_with(a.action, ${params.add(q.action)})`
          : `a.action = ${params.add(q.action)}`,
      );
    }
    if (q.cursor) {
      const c = decodeAuditCursor(q.cursor);
      // Exact microseconds: `at` has them, and a millisecond cursor would skip rows.
      where.push(
        `(a.at, a.id) < ('epoch'::timestamptz + ${params.add(c.atUs)}::bigint * interval '1 microsecond', ${params.add(c.id)}::uuid)`,
      );
    }
    const { rows } = await db.query<AuditRow>(
      `SELECT a.id, a.at, (extract(epoch FROM a.at) * 1000000)::bigint::text AS at_us, a.actor, u.name AS actor_name, u.email AS actor_email,
              a.team_id, t.name AS team_name, a.action, a.entity, a.entity_id, a.before, a.after
         FROM platform.audit_logs a
         -- actor is a user id, 'admin_token' or 'eval_hook': compared as text, never cast.
         LEFT JOIN platform.users u ON u.id::text = a.actor
         LEFT JOIN platform.teams t ON t.id = a.team_id
        ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''}
        ORDER BY a.at DESC, a.id DESC
        LIMIT ${params.add(q.limit + 1)}`,
      params.values,
    );
    const more = rows.length > q.limit;
    const page = more ? rows.slice(0, q.limit) : rows;
    const last = page.at(-1);
    res.json({
      data: page.map(({ at_us: _atUs, ...r }) => ({
        ...r,
        at: r.at.toISOString(),
        actor_kind: r.actor_email ? 'user' : r.actor,
      })),
      next_cursor: more && last ? encodeAuditCursor(last.at_us, last.id) : null,
    });
  });
  return router;
}
