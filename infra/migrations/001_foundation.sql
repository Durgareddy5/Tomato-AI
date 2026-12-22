-- 001_foundation.sql
-- Extensions, schemas and shared helpers. Tables are added by later migrations,
-- one feature at a time (docs/ARCHITECTURE.md §13).

-- pgvector: semantic cache and blocked-topic embeddings
CREATE EXTENSION IF NOT EXISTS vector;

-- Logically separate schemas in one Postgres instance (§13.2):
--   platform: control plane (teams, keys, policies, budgets, ledger, prompts, evals)
--   obs:      observability (traces, spans, attempts, rollups)
--   refund:   the mock business application used by the reference agent
CREATE SCHEMA IF NOT EXISTS platform;
CREATE SCHEMA IF NOT EXISTS obs;
CREATE SCHEMA IF NOT EXISTS refund;

-- Trigger function for append-only / immutable tables
-- (prompt_versions, usage_ledger, ...). Any UPDATE or DELETE raises an error.
CREATE OR REPLACE FUNCTION platform.forbid_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'table %.% is append-only: % is not allowed',
    TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = 'restrict_violation';
END;
$$;

-- Trigger function that keeps an updated_at column current
CREATE OR REPLACE FUNCTION platform.touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
