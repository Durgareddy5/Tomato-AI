-- 008_guardrails.sql
-- Guardrail policy columns and the PII restore audit (docs/ARCHITECTURE.md
-- §8, §13.3). Cache settings join team_policies with the cache (§9).

-- ------------------------------------------------------ guardrail policy ---
-- The bounds are repeated in @tomato/core (guardrails/guardrail-policy.ts):
-- the API rejects bad input with a clear message, the database makes sure
-- nothing else can store it.
ALTER TABLE platform.team_policies
  -- restore: tokens go upstream, the caller gets its values back (default).
  -- mask: values are replaced for good; nothing is kept.
  -- tokenize_only: tokens come back; the client restores them through the API.
  ADD COLUMN pii_mode      text    NOT NULL DEFAULT 'restore'
                                   CHECK (pii_mode IN ('restore', 'mask', 'tokenize_only')),
  -- How long the vault keeps a value: 1 minute to 7 days, 24 h by default.
  ADD COLUMN pii_ttl_s     integer NOT NULL DEFAULT 86400
                                   CHECK (pii_ttl_s BETWEEN 60 AND 604800),
  -- Whether sampled, tokenized previews may be kept in traces (§10.1, §10.5).
  ADD COLUMN store_prompts boolean NOT NULL DEFAULT true;

-- ----------------------------------------------------- PII restore audit ---
-- Who got real values back, never the values themselves (§8.2). Written by
-- the trace worker from the request's trace event: one row per request and
-- token type, with how many values were restored. (request_id, token_type)
-- is unique, so a redelivered event cannot add a second row.
CREATE TABLE platform.pii_restore_audit (
  id          bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  request_id  text        NOT NULL,
  team_id     uuid        NOT NULL,          -- no FK: the audit trail outlives what it describes
  scope       text        NOT NULL,          -- the vault scope: conversation (session) or request id
  token_type  text        NOT NULL CHECK (token_type IN ('PHONE', 'EMAIL', 'AADHAAR', 'PAN')),
  restored    integer     NOT NULL CHECK (restored > 0),
  at          timestamptz NOT NULL,          -- when the gateway restored them
  UNIQUE (request_id, token_type)
);

CREATE INDEX pii_restore_audit_team_at_idx ON platform.pii_restore_audit (team_id, at DESC);

CREATE TRIGGER pii_restore_audit_append_only
  BEFORE UPDATE OR DELETE ON platform.pii_restore_audit
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();
