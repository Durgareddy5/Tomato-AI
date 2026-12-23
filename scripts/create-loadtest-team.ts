/**
 * The load-test team (§17): its key drives `pnpm loadtest` against the mock
 * provider, so the test measures the gateway, never a real provider's quota.
 *
 *   pnpm loadtest:team [rpm=100000]
 *
 * Creates the `loadtest` team (or reuses it) with no budget and a high RPM,
 * issues a new key, writes it to .env as LOADTEST_API_KEY, then revokes the
 * team's older keys. The key is never printed: only its public prefix is.
 * Goes through the control plane's services, so every step is validated
 * and audited exactly as through the admin API.
 */
import { createPgPool, createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { ConfigPublisher } from '../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { teamsRepository } from '../apps/backend/control-plane/src/modules/teams/teams.repository';
import { TeamsService } from '../apps/backend/control-plane/src/modules/teams/teams.service';
import { setEnvVar } from './lib/env-file';

const TEAM = 'loadtest';
const ACTOR = 'script:loadtest-team';
const ENV_FILE = '.env';
const ENV_VAR = 'LOADTEST_API_KEY';

const { DATABASE_URL, REDIS_URL, KEY_HASH_PEPPER } = process.env;
if (!DATABASE_URL || !REDIS_URL || !KEY_HASH_PEPPER) {
  throw new Error('DATABASE_URL, REDIS_URL and KEY_HASH_PEPPER must be set (.env)');
}
const rpm = Number(process.argv[2] ?? 100_000);
if (!Number.isInteger(rpm) || rpm < 1 || rpm > 100_000) {
  throw new Error('usage: pnpm loadtest:team [1 <= rpm <= 100000]');
}

const logger = createLogger({ service: 'loadtest-team-script', level: 'warn' });
const pool = createPgPool({
  connectionString: DATABASE_URL,
  applicationName: 'create-loadtest-team',
});
const redis = createRedis({ url: REDIS_URL, name: 'create-loadtest-team', logger });
try {
  const publisher = new ConfigPublisher(redis, logger);
  const apiKeys = new ApiKeysService(pool, KEY_HASH_PEPPER, publisher);
  const teams = new TeamsService(pool, apiKeys, publisher);

  const existing = (await teamsRepository.list(pool)).find((t) => t.name === TEAM);
  let issued;
  let older: string[] = [];
  if (existing) {
    older = (await apiKeys.list(existing.id)).filter((k) => k.status === 'active').map((k) => k.id);
    issued = await apiKeys.issue(existing.id, { name: 'loadtest', rpm }, ACTOR);
  } else {
    ({ issued } = await teams.createTeam({ name: TEAM, rpm }, ACTOR));
  }

  // Into .env before the old keys go: a failed write leaves the old key working.
  await setEnvVar(ENV_FILE, ENV_VAR, issued.rawKey, "The loadtest team's key (pnpm loadtest:team)");

  for (const id of older) await apiKeys.revoke(id, ACTOR);

  console.log(`team:    ${TEAM}${existing ? ' (existing)' : ' (new, no budget)'}, key rpm ${rpm}`);
  console.log(`key:     ${issued.key.prefix}… written to ${ENV_FILE} as ${ENV_VAR} (not shown)`);
  if (older.length > 0) console.log(`revoked: ${older.length} older key(s) of ${TEAM}`);
} finally {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
