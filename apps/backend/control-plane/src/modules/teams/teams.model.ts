/**
 * Team entity: one row of `platform.teams` as the code sees it.
 * The table itself is defined in infra/migrations/002_tenancy.sql.
 */
export type TeamStatus = 'active' | 'suspended';

export interface Team {
  id: string;
  name: string;
  status: TeamStatus;
  createdAt: Date;
}
