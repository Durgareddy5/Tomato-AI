import type { Queryable } from '@tomato/db';
import type { Team, TeamStatus } from './teams.types';

const COLUMNS = `id, name, status, created_at AS "createdAt"`;

export const teamsRepository = {
  async insert(db: Queryable, team: { id: string; name: string }): Promise<Team> {
    const { rows } = await db.query<Team>(
      `INSERT INTO platform.teams (id, name) VALUES ($1, $2) RETURNING ${COLUMNS}`,
      [team.id, team.name],
    );
    return rows[0]!;
  },

  async list(db: Queryable): Promise<Team[]> {
    const { rows } = await db.query<Team>(
      `SELECT ${COLUMNS} FROM platform.teams ORDER BY created_at DESC`,
    );
    return rows;
  },

  async findById(db: Queryable, id: string): Promise<Team | undefined> {
    const { rows } = await db.query<Team>(`SELECT ${COLUMNS} FROM platform.teams WHERE id = $1`, [
      id,
    ]);
    return rows[0];
  },

  /** Locks the row (FOR UPDATE) so concurrent status changes are serialized. */
  async findByIdForUpdate(db: Queryable, id: string): Promise<Team | undefined> {
    const { rows } = await db.query<Team>(
      `SELECT ${COLUMNS} FROM platform.teams WHERE id = $1 FOR UPDATE`,
      [id],
    );
    return rows[0];
  },

  async setStatus(db: Queryable, id: string, status: TeamStatus): Promise<Team> {
    const { rows } = await db.query<Team>(
      `UPDATE platform.teams SET status = $2 WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, status],
    );
    return rows[0]!;
  },
};
