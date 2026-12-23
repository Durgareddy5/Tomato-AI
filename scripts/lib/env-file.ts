import { readFile, writeFile } from 'node:fs/promises';

/**
 * Sets `name=value` in a dotenv file: replaces the variable's line if it is
 * there, else appends it under `comment`. The file is written with mode
 * 0600 (it holds secrets). Used by the scripts that issue service keys, so
 * a key goes straight to .env and is never printed.
 */
export async function setEnvVar(
  file: string,
  name: string,
  value: string,
  comment: string,
): Promise<void> {
  let env = '';
  try {
    env = await readFile(file, 'utf8');
  } catch {
    // no file yet: create it
  }
  const line = `${name}=${value}`;
  const pattern = new RegExp(`^${name}=.*$`, 'm');
  env = pattern.test(env)
    ? env.replace(pattern, () => line)
    : `${env}${env === '' || env.endsWith('\n') ? '' : '\n'}# ${comment}\n${line}\n`;
  await writeFile(file, env, { mode: 0o600 });
}
