-- 007_analytics.sql
-- Read side of observability (§10.6): what the control plane's analytics
-- API needs to answer quickly.

-- Sums histograms bucket by bucket across rows: the latency histograms of
-- a whole window and group merge inside Postgres, so the API receives one
-- array per group, not every minute row. obs.add_counts is STRICT, so the
-- first non-NULL array becomes the starting state; no rows = NULL (no data).
CREATE AGGREGATE obs.sum_counts(integer[]) (
  SFUNC       = obs.add_counts,
  STYPE       = integer[],
  COMBINEFUNC = obs.add_counts,
  PARALLEL    = SAFE
);

-- Spend over a time window for all teams (the existing index leads with
-- team_id, so it only serves one team at a time).
CREATE INDEX usage_ledger_created_idx ON platform.usage_ledger (created_at);
