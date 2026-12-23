/**
 * Who is calling the control plane, and what they may do (§13.3, §20).
 *
 * - The ADMIN_TOKEN (scripts, the eval runner's setup, the evaluators' curl
 *   examples) can do everything, like a platform admin.
 * - A signed-in user is a platform admin (everything, every team) or a
 *   member of some teams, with one role per team:
 *     owner, admin -> read and manage that team (keys, policies, prompts, evals)
 *     viewer       -> read that team only
 *   Budgets, creating and suspending teams, and platform-wide views
 *   (pipeline, the whole audit log) are for platform admins only: a team
 *   must not raise its own spending limit.
 */
export const TEAM_ROLES = ['owner', 'admin', 'viewer'] as const;
export type TeamRole = (typeof TEAM_ROLES)[number];

export type Principal =
  | { kind: 'admin_token' }
  | {
      kind: 'user';
      userId: string;
      email: string;
      name: string;
      platformAdmin: boolean;
      /** team id -> role */
      teams: ReadonlyMap<string, TeamRole>;
    };

export type Access = 'read' | 'manage';

export const isPlatformAdmin = (p: Principal): boolean =>
  p.kind === 'admin_token' || p.platformAdmin;

/** The most this principal may do with the team, or undefined (not a member). */
export function teamAccess(p: Principal, teamId: string): Access | undefined {
  if (isPlatformAdmin(p)) return 'manage';
  if (p.kind !== 'user') return undefined;
  const role = p.teams.get(teamId);
  if (!role) return undefined;
  return role === 'viewer' ? 'read' : 'manage';
}

export const allows = (granted: Access | undefined, needed: Access): boolean =>
  granted === 'manage' || (granted === 'read' && needed === 'read');

/** What the audit log records as the actor: the user's id, or 'admin_token'. */
export const actorId = (p: Principal): string => (p.kind === 'user' ? p.userId : 'admin_token');
