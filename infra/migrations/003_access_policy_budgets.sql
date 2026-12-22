-- 003_access_policy_budgets.sql
-- Users and roles, guardrail policy, routing policies, budgets, audit log
-- (docs/ARCHITECTURE.md §13.3). Later phases add columns as features land.

-- ---------------------------------------------------------------- access ---
CREATE TABLE platform.users (
  id                 uuid        PRIMARY KEY,
  email              text        NOT NULL UNIQUE CHECK (email = lower(email)),
  name               text        NOT NULL,
  password_hash      text        NOT NULL,             -- scrypt, see §13.3
  is_platform_admin  boolean     NOT NULL DEFAULT false,
  created_at         timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE platform.team_members (
  team_id  uuid NOT NULL REFERENCES platform.teams (id) ON DELETE CASCADE,
  user_id  uuid NOT NULL REFERENCES platform.users (id) ON DELETE CASCADE,
  role     text NOT NULL CHECK (role IN ('owner', 'admin', 'viewer')),
  PRIMARY KEY (team_id, user_id)
);

-- ------------------------------------------------------ guardrail policy ---
-- One row per team. Columns for PII and cache settings arrive with §8 / §9.
CREATE TABLE platform.team_policies (
  team_id     uuid        PRIMARY KEY REFERENCES platform.teams (id) ON DELETE CASCADE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TRIGGER team_policies_touch_updated_at
  BEFORE UPDATE ON platform.team_policies
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- The embedding is filled in by the guardrail stage (§8.3); NULL until then.
CREATE TABLE platform.blocked_topics (
  id          uuid        PRIMARY KEY,
  team_id     uuid        NOT NULL REFERENCES platform.team_policies (team_id) ON DELETE CASCADE,
  topic       text        NOT NULL CHECK (length(topic) BETWEEN 1 AND 200),
  embedding   vector(768),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, topic)
);

-- --------------------------------------------------------------- routing ---
-- Lookup order (§6.1): (team, route) -> (team, default) -> platform default.
CREATE TABLE platform.routing_policies (
  id          uuid        PRIMARY KEY,
  team_id     uuid        REFERENCES platform.teams (id) ON DELETE CASCADE, -- NULL = platform
  route       text,                                                          -- NULL = default
  strategy    text        NOT NULL DEFAULT 'cheapest'
                          CHECK (strategy IN ('cheapest', 'fastest', 'quality')),
  timeout_ms  integer     NOT NULL DEFAULT 60000 CHECK (timeout_ms BETWEEN 1000 AND 300000),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

-- NULLs are not equal in a plain UNIQUE, so (NULL, NULL) could repeat.
-- NULLS NOT DISTINCT (Postgres 15+) makes "one platform default" a real constraint.
CREATE UNIQUE INDEX routing_policies_team_route_key
  ON platform.routing_policies (team_id, route) NULLS NOT DISTINCT;

CREATE TRIGGER routing_policies_touch_updated_at
  BEFORE UPDATE ON platform.routing_policies
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Ordered candidate list: position decides fallback order within a role.
CREATE TABLE platform.routing_policy_providers (
  policy_id  uuid    NOT NULL REFERENCES platform.routing_policies (id) ON DELETE CASCADE,
  position   integer NOT NULL CHECK (position >= 0),
  provider   text    NOT NULL,
  model      text    NOT NULL,
  role       text    NOT NULL DEFAULT 'primary' CHECK (role IN ('primary', 'fallback', 'shadow')),
  weight     integer NOT NULL DEFAULT 100 CHECK (weight BETWEEN 0 AND 100),
  PRIMARY KEY (policy_id, position)
);

-- Platform default: every team without its own policy, including teams made
-- by POST /api/eval/team, routes "auto" through this immediately.
INSERT INTO platform.routing_policies (id, team_id, route, strategy)
VALUES ('00000000-0000-7000-8000-000000000001', NULL, NULL, 'cheapest');

INSERT INTO platform.routing_policy_providers (policy_id, position, provider, model, role) VALUES
  ('00000000-0000-7000-8000-000000000001', 0, 'gemini', 'gemini-3.1-flash-lite', 'primary'),
  ('00000000-0000-7000-8000-000000000001', 1, 'groq',   'openai/gpt-oss-20b',    'primary'),
  ('00000000-0000-7000-8000-000000000001', 2, 'groq',   'qwen/qwen3.8-27b',      'fallback'),
  ('00000000-0000-7000-8000-000000000001', 3, 'gemini', 'gemini-3.5-flash-lite', 'fallback');

-- --------------------------------------------------------------- budgets ---
CREATE TABLE platform.budgets (
  id            uuid          PRIMARY KEY,
  team_id       uuid          NOT NULL REFERENCES platform.teams (id) ON DELETE CASCADE,
  period        text          NOT NULL CHECK (period IN ('daily', 'monthly')),
  limit_inr     numeric(14,4) CHECK (limit_inr >= 0),     -- NULL = no ₹ limit
  limit_tokens  bigint        CHECK (limit_tokens >= 0),  -- NULL = no token limit
  warn_pct      integer       NOT NULL DEFAULT 80 CHECK (warn_pct BETWEEN 1 AND 100),
  created_at    timestamptz   NOT NULL DEFAULT now(),
  updated_at    timestamptz   NOT NULL DEFAULT now(),
  UNIQUE (team_id, period)
);

CREATE TRIGGER budgets_touch_updated_at
  BEFORE UPDATE ON platform.budgets
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- ------------------------------------------------------------- audit log ---
-- Every administrative change, append-only.
CREATE TABLE platform.audit_logs (
  id         uuid        PRIMARY KEY,
  actor      text        NOT NULL,          -- user id, 'admin_token' or 'eval_hook'
  team_id    uuid,                          -- no FK: the audit trail outlives what it describes
  action     text        NOT NULL,          -- e.g. team.create, api_key.revoke
  entity     text        NOT NULL,
  entity_id  text,
  before     jsonb,
  after      jsonb,
  at         timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX audit_logs_team_at_idx ON platform.audit_logs (team_id, at DESC);

CREATE TRIGGER audit_logs_append_only
  BEFORE UPDATE OR DELETE ON platform.audit_logs
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();
