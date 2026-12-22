export type TeamStatus = 'active' | 'suspended';

export interface Team {
  id: string;
  name: string;
  status: TeamStatus;
  createdAt: Date;
}

/** API shape (snake_case, like the rest of the public API). */
export interface TeamDto {
  id: string;
  name: string;
  status: TeamStatus;
  created_at: string;
}

export const toTeamDto = (t: Team): TeamDto => ({
  id: t.id,
  name: t.name,
  status: t.status,
  created_at: t.createdAt.toISOString(),
});
