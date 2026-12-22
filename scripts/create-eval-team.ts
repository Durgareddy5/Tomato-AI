/**
 * The platform's own eval team (§11.2): every eval call goes through the
 * gateway with this team's key, so evals are budgeted, rate-limited, traced
 * and charged like any team's traffic, on their own bill.
 *
 *   pnpm eval:team [monthly_budget_inr=500] [rpm=60]
 *
 * Creates the `platform-evals` team (or reuses it), issues a new key, writes
 * it to .env as EVAL_RUNNER_API_KEY, then revokes the team's older keys
 * (rotation). The key is never printed: only its public prefix is.
 * Goes through the control plane's services, so every step is validated
 * and audited exactly as through the admin API.
 */
import { createPgPool, createRedis } from '@tomato/db';
import { createLogger } from '@tomato/observability';
import { readFile, writeFile } from 'node:fs/promises';
import { ConfigPublisher } from '../apps/backend/control-plane/src/common/events/config-publisher';
import { ApiKeysService } from '../apps/backend/control-plane/src/modules/api-keys/api-keys.service';
import { teamsRepository } from '../apps/backend/control-plane/src/modules/teams/teams.repository';
import { TeamsService } from '../apps/backend/control-plane/src/modules/teams/teams.service';

const TEAM = 'platform-evals';
const ACTOR = 'script:eval-team';
const ENV_FILE = '.env';
const ENV_VAR = 'EVAL_RUNNER_API_KEY';

const { DATABASE_URL, REDIS_URL, KEY_HASH_PEPPER } = process.env;
if (!DATABASE_URL || !REDIS_URL || !KEY_HASH_PEPPER) {
  throw new Error('DATABASE_URL, REDIS_URL and KEY_HASH_PEPPER must be set (.env)');
}
const budgetInr = Number(process.argv[2] ?? 500);
const rpm = Number(process.argv[3] ?? 60);
if (!(budgetInr > 0) || !Number.isInteger(rpm) || rpm < 1) {
  throw new Error('usage: pnpm eval:team [monthly_budget_inr > 0] [rpm >= 1]');
}

const logger = createLogger({ service: 'eval-team-script', level: 'warn' });
const pool = createPgPool({ connectionString: DATABASE_URL, applicationName: 'create-eval-team' });
const redis = createRedis({ url: REDIS_URL, name: 'create-eval-team', logger });
try {
  const publisher = new ConfigPublisher(redis, logger);
  const apiKeys = new ApiKeysService(pool, KEY_HASH_PEPPER, publisher);
  const teams = new TeamsService(pool, apiKeys, publisher);

  const existing = (await teamsRepository.list(pool)).find((t) => t.name === TEAM);
  let issued;
  let older: string[] = [];
  if (existing) {
    older = (await apiKeys.list(existing.id)).filter((k) => k.status === 'active').map((k) => k.id);
    issued = await apiKeys.issue(existing.id, { name: 'eval-runner', rpm }, ACTOR);
  } else {
    ({ issued } = await teams.createTeam({ name: TEAM, rpm, budgetInr }, ACTOR));
  }

  // Into .env before the old keys go: a failed write leaves the old key working.
  let env = '';
  try {
    env = await readFile(ENV_FILE, 'utf8');
  } catch {
    // no .env yet: create it
  }
  const line = `${ENV_VAR}=${issued.rawKey}`;
  const pattern = new RegExp(`^${ENV_VAR}=.*$`, 'm');
  env = pattern.test(env)
    ? env.replace(pattern, line)
    : `${env}${env === '' || env.endsWith('\n') ? '' : '\n'}# The platform-evals team's key (pnpm eval:team)\n${line}\n`;
  await writeFile(ENV_FILE, env, { mode: 0o600 });

  for (const id of older) await apiKeys.revoke(id, ACTOR);

  console.log(
    `team:    ${TEAM}${existing ? ' (existing; budget unchanged)' : ` (new, ₹${budgetInr}/month)`}`,
  );
  console.log(`key:     ${issued.key.prefix}… written to ${ENV_FILE} as ${ENV_VAR} (not shown)`);
  if (older.length > 0) console.log(`revoked: ${older.length} older key(s) of ${TEAM}`);
} finally {
  await Promise.allSettled([pool.end(), redis.quit()]);
}
