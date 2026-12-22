-- 009_trace_guardrails.sql
-- What the guardrails did to each request, and sampled previews
-- (docs/ARCHITECTURE.md §8, §10.1, §10.5). Added to the partitioned parent,
-- so every partition, existing and future, gets the columns. All nullable:
-- older rows and requests that never reached the guardrails have none.

ALTER TABLE obs.traces
  ADD COLUMN pii_mode          text    CHECK (pii_mode IN ('restore', 'mask', 'tokenize_only')),
  -- The kinds found in the request, never the values.
  ADD COLUMN pii_types         text[]  CHECK (pii_types <@ ARRAY['PHONE', 'EMAIL', 'AADHAAR', 'PAN']),
  -- stored | not_needed | unavailable / collision (then masked: fail closed).
  ADD COLUMN pii_vault         text    CHECK (pii_vault IN ('not_needed', 'stored', 'unavailable', 'collision')),
  ADD COLUMN pii_applied       text    CHECK (pii_applied IN ('none', 'tokens', 'masks')),
  -- Values given back to the caller (the detail is in platform.pii_restore_audit).
  ADD COLUMN pii_restored      integer CHECK (pii_restored >= 0),
  ADD COLUMN blocked_topic     text,
  -- NULL: no json_schema response format, or a schema that could not be used.
  ADD COLUMN schema_valid      boolean,
  -- true: the one repair attempt was made (§8.4).
  ADD COLUMN repair_used       boolean,
  -- Tokenized or masked, at most 500 characters, sampled (§10.5).
  ADD COLUMN prompt_preview    text,
  ADD COLUMN response_preview  text;
-- No new index: blocked requests are found by status = 'policy_blocked'
-- (traces_status_created_idx).
