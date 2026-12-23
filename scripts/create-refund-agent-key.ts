/**
 * The reference refund agent's gateway key (§12): the agent is one of the
 * platform's teams, so its LLM calls are rate-limited, budgeted, traced and
 * charged like any team's.
 *
 *   pnpm refund:key [monthly_budget_inr=500] [rpm=60]
 *
 * Uses the `refund-agent` team (created if missing, with that budget),
 * issues a key named `refund-agent-service`, writes it to .env as
 * REFUND_AGENT_API_KEY, then revokes the older keys of that name
 * (rotation; other keys of the team are left alone). The key is never
 * printed: only its public prefix is. Goes through the control plane's
 * services, so every step is validated and audited as through the admin API.
 */
import { createPgPool, createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { ConfigPublisher } from '../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { teamsRepository } from '../apps/backend/control-plane/src/modules/teams/teams.repository';
import { TeamsService } from '../apps/backend/control-plane/src/modules/teams/teams.service';
import { setEnvVar } from './lib/env-file';

const TEAM = 'refund-agent';
const KEY_NAME = 'refund-agent-service';
const ACTOR = 'script:refund-agent-key';
const ENV_FILE = '.env';
const ENV_VAR = 'REFUND_AGENT_API_KEY';

const { DATABASE_URL, REDIS_URL, KEY_HASH_PEPPER } = process.env;
if (!DATABASE_URL || !REDIS_URL || !KEY_HASH_PEPPER) {
  throw new Error('DATABASE_URL, REDIS_URL and KEY_HASH_PEPPER must be set (.env)');
}
const budgetInr = Number(process.argv[2] ?? 500);
const rpm = Number(process.argv[3] ?? 60);
if (!(budgetInr > 0) || !Number.isInteger(rpm) || rpm < 1) {
  throw new Error('usage: pnpm refund:key [monthly_budget_inr > 0] [rpm >= 1]');
}

const logger = createLogger({ service: 'refund-agent-key-script', level: 'warn' });
const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'refund-agent-key' });
const redis = createRedis({ url: REDIS_URL, name: 'refund-agent-key', logger });
try {
  const publisher = new ConfigPublisher(redis, logger);
  const apiKeys = new ApiKeysService(pool, KEY_HASH_PEPPER, publisher);
  const teams = new TeamsService(pool, apiKeys, publisher);

  let team = (await teamsRepository.list(pool)).find((t) => t.name === TEAM);
  const created = !team;
  if (!team) {
    // createTeam always issues a first key, named 'default': not this service's, so revoked.
    const result = await teams.createTeam({ name: TEAM, rpm, budgetInr }, ACTOR);
    await apiKeys.revoke(result.issued.key.id, ACTOR);
    team = result.team;
  }
  const older = (await apiKeys.list(team.id))
    .filter((k) => k.status === 'active' && k.name === KEY_NAME)
    .map((k) => k.id);
  const issued = await apiKeys.issue(team.id, { name: KEY_NAME, rpm }, ACTOR);

  // Into .env before the old keys go: a failed write leaves the old key working.
  await setEnvVar(
    ENV_FILE,
    ENV_VAR,
    issued.rawKey,
    "The refund agent's gateway key (pnpm refund:key)",
  );

  for (const id of older) await apiKeys.revoke(id, ACTOR);

  console.log(
    `team:    ${TEAM}${created ? ` (new, ₹${budgetInr}/month)` : ' (existing; budget unchanged)'}`,
  );
  console.log(`key:     ${issued.key.prefix}… written to ${ENV_FILE} as ${ENV_VAR} (not shown)`);
  if (older.length > 0) console.log(`revoked: ${older.length} older ${KEY_NAME} key(s)`);
} finally {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
