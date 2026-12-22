-- 005_pricing_usage_ledger.sql
-- Versioned prices, reservations and the append-only usage ledger
-- (docs/ARCHITECTURE.md §7.2, §7.3, §13.3).
--
-- Money is stored EXACTLY. Prices have at most 6 decimals per 1M tokens and
-- the USD->INR rate 4 decimals, so the cost of N tokens is exact with
-- 12 decimals in USD and 16 in INR. Rounding happens only for display.

-- GiST support for plain equality, needed by the "no overlapping price
-- versions" exclusion constraint below.
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- --------------------------------------------------------------- pricing ---
-- One row per price VERSION of a model. A price change is a new row (and the
-- previous row's effective_to is set): never an edit, so every past charge
-- can be reproduced from the pricing_id stored on its ledger row.
CREATE TABLE platform.provider_pricing (
  id                   uuid          PRIMARY KEY,
  provider             text          NOT NULL,
  model                text          NOT NULL,
  currency             text          NOT NULL DEFAULT 'USD' CHECK (currency = 'USD'),
  input_per_1m         numeric(18,6) NOT NULL CHECK (input_per_1m >= 0),
  cached_input_per_1m  numeric(18,6)          CHECK (cached_input_per_1m >= 0), -- NULL = no cache discount
  output_per_1m        numeric(18,6) NOT NULL CHECK (output_per_1m >= 0),       -- reasoning tokens bill here
  usd_inr_rate         numeric(12,4) NOT NULL CHECK (usd_inr_rate > 0),
  usd_inr_rate_date    date          NOT NULL,
  usd_inr_rate_source  text          NOT NULL,
  price_source         text          NOT NULL,                                  -- provider pricing page
  price_checked_on     date          NOT NULL,
  effective_from       timestamptz   NOT NULL,                                  -- '-infinity' = since always
  effective_to         timestamptz,                                             -- NULL = still in force
  created_at           timestamptz   NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  -- At any instant, a model has at most one price.
  CONSTRAINT provider_pricing_no_overlap EXCLUDE USING gist (
    provider WITH =,
    model WITH =,
    tstzrange(effective_from, effective_to, '[)') WITH &&
  )
);

-- Price rows are evidence for past charges: the only change allowed is closing
-- an open version (effective_to: NULL -> a time). Deleting is never allowed.
CREATE OR REPLACE FUNCTION platform.provider_pricing_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'provider_pricing rows cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF OLD.effective_to IS NOT NULL
     OR (to_jsonb(NEW) - 'effective_to') IS DISTINCT FROM (to_jsonb(OLD) - 'effective_to') THEN
    RAISE EXCEPTION 'provider_pricing: only closing an open version (effective_to) is allowed'
      USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER provider_pricing_guard
  BEFORE UPDATE OR DELETE ON platform.provider_pricing
  FOR EACH ROW EXECUTE FUNCTION platform.provider_pricing_guard();

-- ---------------------------------------------------------- reservations ---
-- Durable record of each request's budget reservation (§7.2). Written
-- asynchronously by the ledger writer from the `usage` stream; the live,
-- atomic reservation is in Redis.
CREATE TABLE platform.usage_reservations (
  request_id       text          PRIMARY KEY,
  team_id          uuid          NOT NULL,            -- no FK: records outlive what they describe
  key_id           uuid,
  reserved_inr     numeric(28,16) NOT NULL CHECK (reserved_inr >= 0),
  reserved_tokens  bigint        NOT NULL CHECK (reserved_tokens >= 0),
  status           text          NOT NULL CHECK (status IN ('held', 'settled', 'released', 'expired')),
  created_at       timestamptz   NOT NULL,
  settled_at       timestamptz
);

CREATE INDEX usage_reservations_team_created_idx
  ON platform.usage_reservations (team_id, created_at);

-- ---------------------------------------------------------------- ledger ---
-- The money truth (§7.3): append-only, exact, reproducible.
CREATE TABLE platform.usage_ledger (
  id                 uuid           PRIMARY KEY,
  request_id         text           NOT NULL,
  team_id            uuid,                             -- NULL = the platform account (shadow traffic)
  key_id             uuid,
  kind               text           NOT NULL
                     CHECK (kind IN ('charge', 'embedding', 'shadow', 'eval', 'adjustment')),
  provider           text,
  model              text,
  pricing_id         uuid           REFERENCES platform.provider_pricing (id),
  usd_inr_rate       numeric(12,4),
  prompt_tokens      integer        NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  cached_tokens      integer        NOT NULL DEFAULT 0 CHECK (cached_tokens >= 0),
  completion_tokens  integer        NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  reasoning_tokens   integer        NOT NULL DEFAULT 0 CHECK (reasoning_tokens >= 0),
  cost_usd           numeric(24,12) NOT NULL,
  cost_inr           numeric(28,16) NOT NULL,
  usage_estimated    boolean        NOT NULL DEFAULT false,
  note               text,                             -- adjustments: why
  created_at         timestamptz    NOT NULL,
  -- Cached tokens are a subset of the prompt, reasoning a subset of the completion.
  CHECK (cached_tokens <= prompt_tokens),
  CHECK (reasoning_tokens <= completion_tokens),
  -- Only adjustments may be negative.
  CHECK (kind = 'adjustment' OR (cost_usd >= 0 AND cost_inr >= 0)),
  -- A priced row names its price and rate; an adjustment may not.
  CHECK (kind = 'adjustment' OR (pricing_id IS NOT NULL AND usd_inr_rate IS NOT NULL))
);

-- Idempotency: a request is charged at most once per kind, however many
-- times the stream redelivers it. Corrections are new 'adjustment' rows.
CREATE UNIQUE INDEX usage_ledger_request_kind_key
  ON platform.usage_ledger (request_id, kind) WHERE kind <> 'adjustment';

CREATE INDEX usage_ledger_team_created_idx ON platform.usage_ledger (team_id, created_at);

CREATE TRIGGER usage_ledger_append_only
  BEFORE UPDATE OR DELETE ON platform.usage_ledger
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- ----------------------------------------------------------- budget view ---
-- Spend per team and budget period, computed from the ledger: the TRUE figure
-- that Redis counters are reconciled against. Periods are in IST
-- (Asia/Kolkata), decided 2026-12-22. Shadow costs belong to the platform
-- account (team_id NULL) and so never count against a team.
CREATE VIEW platform.v_budget_usage AS
SELECT team_id,
       'daily'::text AS period,
       (created_at AT TIME ZONE 'Asia/Kolkata')::date AS period_start,
       sum(cost_inr) AS spent_inr,
       sum(prompt_tokens + completion_tokens)::bigint AS spent_tokens
  FROM platform.usage_ledger
 WHERE team_id IS NOT NULL
 GROUP BY team_id, (created_at AT TIME ZONE 'Asia/Kolkata')::date
UNION ALL
SELECT team_id,
       'monthly'::text,
       date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata')::date,
       sum(cost_inr),
       sum(prompt_tokens + completion_tokens)::bigint
  FROM platform.usage_ledger
 WHERE team_id IS NOT NULL
 GROUP BY team_id, date_trunc('month', created_at AT TIME ZONE 'Asia/Kolkata');
