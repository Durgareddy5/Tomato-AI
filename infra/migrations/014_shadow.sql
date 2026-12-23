-- 014_shadow.sql
-- Shadow traffic (docs/ARCHITECTURE.md §11.3): after a served answer, a
-- sample of requests is sent again to a candidate model, never shown to the
-- client and never executed (tool calls are compared, not run).
--
-- Configuration needs no new column: a routing policy's entry with role
-- 'shadow' (003) names the candidate, and its weight (0-100) is the share
-- of the policy's requests copied to it. At most one per policy.
CREATE UNIQUE INDEX routing_policy_providers_one_shadow
  ON platform.routing_policy_providers (policy_id) WHERE role = 'shadow';

-- ------------------------------------------------------- shadow results ---
-- One row per shadow call, written by the gateway after the response.
-- The cost is the platform's (a usage_ledger row of kind 'shadow' with
-- team_id NULL, same request_id): it never counts against the team.
CREATE TABLE platform.shadow_results (
  request_id          text        PRIMARY KEY,           -- the served request (= its trace)
  team_id             uuid        NOT NULL REFERENCES platform.teams (id) ON DELETE CASCADE,
  route               text,                              -- NULL = no X-Tomato-Route
  policy_id           uuid,                              -- the policy that asked for it
  served_provider     text        NOT NULL,
  served_model        text        NOT NULL,
  served_latency_ms   double precision CHECK (served_latency_ms >= 0),
  served_cost_inr     numeric(28,16),
  candidate_provider  text        NOT NULL,
  candidate_model     text        NOT NULL,
  status              text        NOT NULL CHECK (status IN ('ok', 'error')),
  error               text,                              -- error kind when status = 'error'
  latency_ms          double precision CHECK (latency_ms >= 0),
  prompt_tokens       integer     CHECK (prompt_tokens >= 0),
  completion_tokens   integer     CHECK (completion_tokens >= 0),
  cost_inr            numeric(28,16),
  -- 0..1. JSON answers: share of fields equal; text: word overlap; tool
  -- calls: same tools with the same arguments. NULL when status = 'error'.
  agreement           double precision CHECK (agreement BETWEEN 0 AND 1),
  agreement_kind      text        CHECK (agreement_kind IN ('json', 'text', 'tools')),
  -- Previews only when the team allows them (store_prompts), as served:
  -- tokenized, never restored values (§8.2).
  served_preview      text,
  candidate_preview   text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'ok') = (agreement IS NOT NULL))
);
CREATE INDEX shadow_results_team_idx ON platform.shadow_results (team_id, created_at DESC);
