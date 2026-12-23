-- 013_admin_console.sql
-- Sign-in for the admin console (docs/ARCHITECTURE.md §13.3, §20): sessions
-- of platform.users, and the indexes the console's reads need.
--
-- Roles already exist (003): platform.users.is_platform_admin and
-- platform.team_members.role (owner · admin · viewer). The control plane
-- enforces them on every route; ADMIN_TOKEN stays for scripts.

-- ------------------------------------------------------------- sessions ---
-- The cookie holds 32 random bytes; only their SHA-256 is stored, so a
-- database dump cannot be used to sign in, and signing out deletes the row
-- (the session ends at once, unlike a self-contained token).
CREATE TABLE platform.user_sessions (
  token_hash  text        PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  user_id     uuid        NOT NULL REFERENCES platform.users (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX user_sessions_user_idx ON platform.user_sessions (user_id);
CREATE INDEX user_sessions_expires_idx ON platform.user_sessions (expires_at);

-- Shown on the team's members list.
ALTER TABLE platform.users ADD COLUMN last_login_at timestamptz;

-- A user's teams are read on every console request (the primary key starts
-- with team_id, so it cannot serve a lookup by user).
CREATE INDEX team_members_user_idx ON platform.team_members (user_id);

-- The platform-wide audit log, newest first (003 indexes it per team only).
CREATE INDEX audit_logs_at_idx ON platform.audit_logs (at DESC, id DESC);
