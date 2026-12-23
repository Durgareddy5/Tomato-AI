import type { Queryable } from './postgres';

/**
 * The refund agent's own database role (§13.2): it stands in for a separate
 * business application, so it may use the `refund` schema and nothing else.
 * Run after the migrations, on every deploy (idempotent): it creates the
 * role or resets its password, and grants on the tables that exist now
 * plus, by default privileges, on any the migrations add later.
 *
 * Besides its tables it needs USAGE on schema `platform` and EXECUTE on the
 * two trigger functions its tables call (append-only and updated_at): a
 * trigger runs with the privileges of the user whose statement fired it.
 * USAGE on a schema grants no access to its tables.
 */
export async function ensureRefundRole(
  db: Queryable,
  role: string,
  password: string,
): Promise<void> {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(role)) throw new Error(`invalid role name: ${role}`);
  if (password.length < 16)
    throw new Error('the refund role password must be at least 16 characters');

  const exists = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
  // Identifiers and the password are quoted by Postgres itself (format %I / %L).
  const { rows } = await db.query<{ sql: string }>(
    `SELECT format('${exists.rowCount ? 'ALTER' : 'CREATE'} ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD %L', $1::text, $2::text) AS sql`,
    [role, password],
  );
  await db.query(rows[0]!.sql);

  const r = `"${role}"`; // validated above: lowercase letters, digits and _ only
  for (const sql of [
    `GRANT USAGE ON SCHEMA refund TO ${r}`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA refund TO ${r}`,
    `GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA refund TO ${r}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA refund GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${r}`,
    `ALTER DEFAULT PRIVILEGES IN SCHEMA refund GRANT USAGE, SELECT ON SEQUENCES TO ${r}`,
    `GRANT USAGE ON SCHEMA platform TO ${r}`,
    `GRANT EXECUTE ON FUNCTION platform.forbid_mutation(), platform.touch_updated_at() TO ${r}`,
  ]) {
    await db.query(sql);
  }
}
