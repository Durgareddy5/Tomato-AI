import type { Queryable } from '@tomato/db';
import type { TeamRole } from './auth.model';

export interface UserForLogin {
  id: string;
  email: string;
  name: string;
  password_hash: string;
}

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  platform_admin: boolean;
  teams: Array<{ team_id: string; role: TeamRole }>;
}

export interface Membership {
  team_id: string;
  team_name: string;
  team_status: string;
  role: TeamRole;
}

export interface TeamMember {
  user_id: string;
  email: string;
  name: string;
  role: TeamRole;
  last_login_at: Date | null;
}

export const authRepository = {
  async userForLogin(db: Queryable, email: string): Promise<UserForLogin | undefined> {
    const { rows } = await db.query<UserForLogin>(
      `SELECT id, email, name, password_hash FROM platform.users WHERE email = $1`,
      [email],
    );
    return rows[0];
  },

  /** Creates the session and records the sign-in, together. */
  async createSession(db: Queryable, tokenHash: string, userId: string, expiresAt: Date) {
    await db.query(
      `WITH s AS (
         INSERT INTO platform.user_sessions (token_hash, user_id, expires_at) VALUES ($1, $2, $3)
       )
       UPDATE platform.users SET last_login_at = now() WHERE id = $2`,
      [tokenHash, userId, expiresAt],
    );
  },

  /**
   * The session's user and their teams, in one query: run on every console
   * request, so a role change or a removed membership applies at once.
   */
  async sessionUser(db: Queryable, tokenHash: string, now: Date): Promise<SessionUser | undefined> {
    const { rows } = await db.query<SessionUser>(
      `SELECT u.id, u.email, u.name, u.is_platform_admin AS platform_admin,
              COALESCE(
                json_agg(json_build_object('team_id', m.team_id, 'role', m.role))
                  FILTER (WHERE m.team_id IS NOT NULL),
                '[]'
              ) AS teams
         FROM platform.user_sessions s
         JOIN platform.users u ON u.id = s.user_id
         LEFT JOIN platform.team_members m ON m.user_id = u.id
        WHERE s.token_hash = $1 AND s.expires_at > $2
        GROUP BY u.id`,
      [tokenHash, now],
    );
    return rows[0];
  },

  async deleteSession(db: Queryable, tokenHash: string): Promise<void> {
    await db.query(`DELETE FROM platform.user_sessions WHERE token_hash = $1`, [tokenHash]);
  },

  async deleteExpiredSessions(db: Queryable, now: Date): Promise<number> {
    const { rowCount } = await db.query(
      `DELETE FROM platform.user_sessions WHERE expires_at <= $1`,
      [now],
    );
    return rowCount ?? 0;
  },

  /** The user's teams with their names, for the console's team switcher. */
  async memberships(db: Queryable, userId: string): Promise<Membership[]> {
    const { rows } = await db.query<Membership>(
      `SELECT t.id AS team_id, t.name AS team_name, t.status AS team_status, m.role
         FROM platform.team_members m
         JOIN platform.teams t ON t.id = m.team_id
        WHERE m.user_id = $1
        ORDER BY t.name`,
      [userId],
    );
    return rows;
  },

  async members(db: Queryable, teamId: string): Promise<TeamMember[]> {
    const { rows } = await db.query<TeamMember>(
      `SELECT u.id AS user_id, u.email, u.name, m.role, u.last_login_at
         FROM platform.team_members m
         JOIN platform.users u ON u.id = m.user_id
        WHERE m.team_id = $1
        ORDER BY CASE m.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END, u.name`,
      [teamId],
    );
    return rows;
  },
};
