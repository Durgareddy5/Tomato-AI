-- 011_prompts_evals.sql
-- The prompt registry and evaluations (docs/ARCHITECTURE.md §11, §13.3,
-- §13.4), and the prompt a request used in its trace (§10.1).
--
-- What may never change is enforced here, not only in the API: versions,
-- dataset versions, cases, promotions and results are append-only (the
-- forbid_mutation trigger), so a result always points at exactly what was
-- run. Teams are never deleted (they are suspended), so these tables
-- reference them without ON DELETE CASCADE: a cascade could not delete
-- append-only rows anyway.

-- ------------------------------------------------------------- prompts ---
-- A team's prompt, addressed as (team, name). The bounds of names, labels
-- and variables are repeated in @tomato/core (prompts/prompt-template.ts).
CREATE TABLE platform.prompts (
  id           uuid        PRIMARY KEY,
  team_id      uuid        NOT NULL REFERENCES platform.teams (id),
  name         text        NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  description  text        NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, name)
);

-- One immutable version: a change is a new version (§11.1). `template` is the
-- system message, logic-free ({{variable}} only). `variables` declares them
-- (name, type, required); `config` holds recommended request settings
-- (temperature, max_tokens, response_format, tools…), never the model.
CREATE TABLE platform.prompt_versions (
  id          uuid        PRIMARY KEY,
  prompt_id   uuid        NOT NULL REFERENCES platform.prompts (id),
  version     integer     NOT NULL CHECK (version >= 1),
  template    text        NOT NULL CHECK (char_length(template) BETWEEN 1 AND 20000),
  variables   jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(variables) = 'array'),
  config      jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(config) = 'object'),
  message     text        NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
  author      text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (prompt_id, version),
  -- Lets labels and runs prove a version belongs to their prompt.
  UNIQUE (prompt_id, id)
);

CREATE TRIGGER prompt_versions_immutable
  BEFORE UPDATE OR DELETE ON platform.prompt_versions
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- ----------------------------------------------------------- eval runs ---
-- Defined before labels' history, which names the run a promotion was based on.

-- A dataset: versions of cases. Every edit is a new version (§11.2).
CREATE TABLE platform.eval_datasets (
  id           uuid        PRIMARY KEY,
  team_id      uuid        NOT NULL REFERENCES platform.teams (id),
  name         text        NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,63}$'),
  description  text        NOT NULL DEFAULT '' CHECK (char_length(description) <= 500),
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (team_id, name)
);

CREATE TABLE platform.eval_dataset_versions (
  id          uuid        PRIMARY KEY,
  dataset_id  uuid        NOT NULL REFERENCES platform.eval_datasets (id),
  version     integer     NOT NULL CHECK (version >= 1),
  message     text        NOT NULL CHECK (char_length(message) BETWEEN 1 AND 500),
  case_count  integer     NOT NULL CHECK (case_count BETWEEN 1 AND 500),
  created_by  text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (dataset_id, version)
);

CREATE TRIGGER eval_dataset_versions_immutable
  BEFORE UPDATE OR DELETE ON platform.eval_dataset_versions
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- One case: input (prompt variables and the conversation), what is expected,
-- and how it is scored. The shapes are checked by @tomato/core (evals/eval-case.ts).
CREATE TABLE platform.eval_cases (
  id                  uuid    PRIMARY KEY,
  dataset_version_id  uuid    NOT NULL REFERENCES platform.eval_dataset_versions (id),
  position            integer NOT NULL CHECK (position >= 1),
  name                text    NOT NULL CHECK (char_length(name) BETWEEN 1 AND 200),
  input               jsonb   NOT NULL CHECK (jsonb_typeof(input) = 'object'),
  expected            jsonb   NOT NULL CHECK (jsonb_typeof(expected) = 'object'),
  scorer              text    NOT NULL CHECK (scorer IN ('exact_decision', 'json_field', 'expected_tools')),
  UNIQUE (dataset_version_id, position)
);

CREATE TRIGGER eval_cases_immutable
  BEFORE UPDATE OR DELETE ON platform.eval_cases
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- A comparison job: prompt versions x models over one dataset version.
-- Claimed by an eval runner with FOR UPDATE SKIP LOCKED; a runner that stops
-- heartbeating loses its claim, and the next one resumes (results are
-- unique per cell, so nothing is run twice).
CREATE TABLE platform.eval_runs (
  id                  uuid        PRIMARY KEY,
  team_id             uuid        NOT NULL REFERENCES platform.teams (id),
  prompt_id           uuid        NOT NULL REFERENCES platform.prompts (id),
  dataset_version_id  uuid        NOT NULL REFERENCES platform.eval_dataset_versions (id),
  prompt_version_ids  uuid[]      NOT NULL CHECK (cardinality(prompt_version_ids) BETWEEN 1 AND 4),
  models              text[]      NOT NULL CHECK (cardinality(models) BETWEEN 1 AND 4),
  -- What the runner applied to every call (temperature 0, no fallback, no cache).
  settings            jsonb       NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(settings) = 'object'),
  status              text        NOT NULL DEFAULT 'queued'
                                  CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  error               text        CHECK (char_length(error) <= 1000),
  created_by          text        NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  started_at          timestamptz,
  heartbeat_at        timestamptz,
  finished_at         timestamptz,
  CHECK ((status IN ('succeeded', 'failed')) = (finished_at IS NOT NULL))
);

-- The runner's queue: oldest queued (or abandoned) run first.
CREATE INDEX eval_runs_queue_idx ON platform.eval_runs (created_at)
  WHERE status IN ('queued', 'running');
CREATE INDEX eval_runs_team_idx ON platform.eval_runs (team_id, created_at DESC);

-- One cell: a case, run with one prompt version on one model. `request_id`
-- is the gateway's: the trace and the ledger rows (the cost) join on it.
-- `correct` is NULL when the call failed (`error` says why).
CREATE TABLE platform.eval_results (
  id                 uuid        PRIMARY KEY,
  run_id             uuid        NOT NULL REFERENCES platform.eval_runs (id),
  case_id            uuid        NOT NULL REFERENCES platform.eval_cases (id),
  prompt_version_id  uuid        NOT NULL REFERENCES platform.prompt_versions (id),
  model              text        NOT NULL,
  request_id         text,
  http_status        integer,
  output             jsonb,
  correct            boolean,
  valid_json         boolean,
  detail             text        CHECK (char_length(detail) <= 1000),
  error              text        CHECK (char_length(error) <= 1000),
  latency_ms         integer     CHECK (latency_ms >= 0),
  prompt_tokens      integer     CHECK (prompt_tokens >= 0),
  completion_tokens  integer     CHECK (completion_tokens >= 0),
  created_at         timestamptz NOT NULL DEFAULT now(),
  UNIQUE (run_id, case_id, prompt_version_id, model),
  CHECK ((error IS NULL) = (correct IS NOT NULL))
);

CREATE INDEX eval_results_request_idx ON platform.eval_results (request_id);

CREATE TRIGGER eval_results_immutable
  BEFORE UPDATE OR DELETE ON platform.eval_results
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- -------------------------------------------------------------- labels ---
-- Labels are like git tags: promotion = moving one row (§11.1). The
-- composite key proves the version belongs to the label's prompt.
CREATE TABLE platform.prompt_labels (
  prompt_id   uuid        NOT NULL REFERENCES platform.prompts (id),
  label       text        NOT NULL CHECK (label ~ '^[a-z][a-z0-9_-]{0,31}$'),
  version_id  uuid        NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (prompt_id, label),
  FOREIGN KEY (prompt_id, version_id) REFERENCES platform.prompt_versions (prompt_id, id)
);

CREATE TRIGGER prompt_labels_touch_updated_at
  BEFORE UPDATE ON platform.prompt_labels
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Who moved which label, from which version to which, why, and the eval
-- run it was based on. Rollback = moving the label back (a new row).
CREATE TABLE platform.prompt_promotions (
  id               uuid        PRIMARY KEY,
  prompt_id        uuid        NOT NULL REFERENCES platform.prompts (id),
  label            text        NOT NULL,
  from_version_id  uuid,
  to_version_id    uuid        NOT NULL,
  eval_run_id      uuid        REFERENCES platform.eval_runs (id),
  reason           text        NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  actor            text        NOT NULL,
  at               timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (prompt_id, from_version_id) REFERENCES platform.prompt_versions (prompt_id, id),
  FOREIGN KEY (prompt_id, to_version_id) REFERENCES platform.prompt_versions (prompt_id, id)
);

CREATE INDEX prompt_promotions_prompt_idx ON platform.prompt_promotions (prompt_id, at DESC);

CREATE TRIGGER prompt_promotions_append_only
  BEFORE UPDATE OR DELETE ON platform.prompt_promotions
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- -------------------------------------------------------------- traces ---
-- The prompt a request was rendered from (gateway-side rendering, §11.1).
ALTER TABLE obs.traces
  ADD COLUMN prompt_name     text,
  ADD COLUMN prompt_label    text,
  ADD COLUMN prompt_version  integer CHECK (prompt_version >= 1);
