/**
 * Test logins for the admin console (§20, README "Test logins"):
 *
 *   pnpm db:seed:console
 *
 *   admin@tomato.demo            platform admin: every team, budgets, pipeline, audit
 *   owner@checkout.tomato.demo   owner of team "checkout": keys, routing, policies, prompts
 *   viewer@checkout.tomato.demo  viewer of "checkout" and "refund-agent": read-only
 *                                (refund-agent: to see real agent conversations)
 *
 * Password: CONSOLE_DEMO_PASSWORD (default "tomato-demo", refused in
 * production). Idempotent: users and roles are upserted, so each run also
 * resets the passwords. Team "checkout" is created through the control
 * plane's service (validated and audited) if missing; its first key, which
 * nobody saw, is revoked.
 */
import { hashPassword, newId } from '@tomato/core';
import { createPgPool, createRedis, withTransaction } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { ConfigPublisher } from '../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import type { TeamRole } from '../apps/backend/control-plane/src/modules/auth/auth.model';
import { teamsRepository } from '../apps/backend/control-plane/src/modules/teams/teams.repository';
import { TeamsService } from '../apps/backend/control-plane/src/modules/teams/teams.service';

const ACTOR = 'script:seed-console';
const DEFAULT_PASSWORD = 'tomato-demo';

const USERS: Array<{
  email: string;
  name: string;
  platformAdmin: boolean;
  teams: Array<[team: string, role: TeamRole]>;
}> = [
  { email: 'admin@tomato.demo', name: 'Ananya Rao', platformAdmin: true, teams: [] },
  {
    email: 'owner@checkout.tomato.demo',
    name: 'Vikram Mehta',
    platformAdmin: false,
    teams: [['checkout', 'owner']],
  },
  {
    email: 'viewer@checkout.tomato.demo',
    name: 'Neha Kapoor',
    platformAdmin: false,
    teams: [
      ['checkout', 'viewer'],
      ['refund-agent', 'viewer'],
    ],
  },
];

const { DATABASE_URL, REDIS_URL, KEY_HASH_PEPPER, NODE_ENV } = process.env;
if (!DATABASE_URL || !REDIS_URL || !KEY_HASH_PEPPER) {
  throw new Error('DATABASE_URL, REDIS_URL and KEY_HASH_PEPPER must be set (.env)');
}
const password = process.env['CONSOLE_DEMO_PASSWORD'] ?? DEFAULT_PASSWORD;
if (password.length < 8) throw new Error('CONSOLE_DEMO_PASSWORD: at least 8 characters');
if (NODE_ENV === 'production' && password === DEFAULT_PASSWORD) {
  throw new Error('Set CONSOLE_DEMO_PASSWORD: the default password is for local development only');
}

const logger = createLogger({ service: 'seed-console', level: 'warn' });
const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'seed-console' });
const redis = createRedis({ url: REDIS_URL, name: 'seed-console', logger });
try {
  const publisher = new ConfigPublisher(redis, logger);
  const apiKeys = new ApiKeysService(pool, KEY_HASH_PEPPER, publisher);
  const teams = new TeamsService(pool, apiKeys, publisher);

  let checkout = (await teamsRepository.list(pool)).find((t) => t.name === 'checkout');
  if (!checkout) {
    const created = await teams.createTeam({ name: 'checkout', rpm: 60, budgetInr: 100 }, ACTOR);
    await apiKeys.revoke(created.issued.key.id, ACTOR);
    checkout = created.team;
    console.log('team:    checkout (new, ₹100/month)');
  }
  const teamIds = new Map((await teamsRepository.list(pool)).map((t) => [t.name, t.id]));
  const passwordHash = await hashPassword(password);

  await withTransaction(pool, async (db) => {
    for (const u of USERS) {
      const { rows } = await db.query<{ id: string }>(
        `INSERT INTO platform.users (id, email, name, password_hash, is_platform_admin)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (email) DO UPDATE
           SET name = EXCLUDED.name, password_hash = EXCLUDED.password_hash,
               is_platform_admin = EXCLUDED.is_platform_admin
         RETURNING id`,
        [newId(), u.email, u.name, passwordHash, u.platformAdmin],
      );
      const userId = rows[0]!.id;
      // The listed roles exactly: a membership removed from this file goes too.
      await db.query(`DELETE FROM platform.team_members WHERE user_id = $1`, [userId]);
      const roles: string[] = [];
      for (const [teamName, role] of u.teams) {
        const teamId = teamIds.get(teamName);
        if (!teamId) {
          console.log(`skipped: ${u.email} → ${teamName} (no such team yet; run its seed first)`);
          continue;
        }
        await db.query(
          `INSERT INTO platform.team_members (team_id, user_id, role) VALUES ($1, $2, $3)`,
          [teamId, userId, role],
        );
        roles.push(`${role} of ${teamName}`);
      }
      const what = u.platformAdmin ? 'platform admin' : roles.join(', ') || 'no teams';
      console.log(`user:    ${u.email.padEnd(28)} ${what}`);
    }
  });
  console.log(
    `password: ${password === DEFAULT_PASSWORD ? DEFAULT_PASSWORD : '(CONSOLE_DEMO_PASSWORD)'}`,
  );
} finally {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
