-- 006_traces.sql
-- Observability (§10, §13.5): traces, provider attempts, agent spans and
-- per-minute rollups. Written only by the trace worker, from the `traces`
-- Redis stream; the gateway never touches these tables.
--
-- Traces, attempts and spans are partitioned by UTC day: retention (30 days)
-- drops whole partitions, which is instant, unlike DELETE. Postgres requires
-- the partition key in every unique constraint, so it is part of each
-- primary key; it comes from the event itself, so a redelivered event has
-- the same value and ON CONFLICT DO NOTHING still removes the duplicate.
-- There is deliberately no DEFAULT partition: rows in it would block
-- creating the real partition for their day later.

-- ------------------------------------------------------------------ traces ---
-- One row per gateway request (keyed by OUR request id). Many requests can
-- share a trace_id: every call of one agent conversation, via traceparent.
CREATE TABLE obs.traces (
  request_id         text             NOT NULL,
  created_at         timestamptz      NOT NULL,           -- arrival time
  trace_id           text             NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id            text             NOT NULL CHECK (span_id ~ '^[0-9a-f]{16}$'),
  parent_span_id     text             CHECK (parent_span_id ~ '^[0-9a-f]{16}$'),
  session_id         text,                                -- agent conversation (Phase 10)
  client_request_id  text,                                -- the client's X-Request-Id
  team_id            uuid,                                -- NULL: authentication failed
  key_id             uuid,
  key_prefix         text,                                -- never the key itself
  route              text,
  status             text             NOT NULL CHECK (status IN (
                       'success', 'client_error', 'auth_error', 'rate_limited',
                       'budget_exceeded', 'budget_unavailable', 'providers_rate_limited',
                       'policy_blocked', 'provider_failed', 'client_aborted', 'server_error')),
  http_status        smallint         NOT NULL CHECK (http_status BETWEEN 100 AND 599),
  error_code         text,
  stream             boolean          NOT NULL,
  requested_model    text,
  provider           text,                                -- the one that served it
  model              text,
  fallback_used      boolean          NOT NULL,
  pinned             boolean          NOT NULL DEFAULT false,
  policy_id          uuid,
  routing_reason     text,
  attempt_count      smallint         NOT NULL CHECK (attempt_count >= 0),
  skipped            jsonb            NOT NULL DEFAULT '[]',
  chaos              text[],
  max_tokens         integer          CHECK (max_tokens > 0),
  max_tokens_source  text             CHECK (max_tokens_source IN ('client', 'default', 'lowered')),
  finish_reason      text,
  truncated          text,
  prompt_tokens      integer          CHECK (prompt_tokens >= 0),
  cached_tokens      integer          CHECK (cached_tokens >= 0),
  completion_tokens  integer          CHECK (completion_tokens >= 0),
  reasoning_tokens   integer          CHECK (reasoning_tokens >= 0),
  cost_inr           numeric(28,16)   CHECK (cost_inr >= 0),  -- the ledger's exact figure
  usage_estimated    boolean,
  latency_ms         double precision NOT NULL CHECK (latency_ms >= 0),
  ttft_ms            double precision CHECK (ttft_ms >= 0),
  provider_ms        double precision CHECK (provider_ms >= 0),
  overhead_ms        double precision CHECK (overhead_ms >= 0),
  timings            jsonb            NOT NULL DEFAULT '{}',
  PRIMARY KEY (request_id, created_at),
  CHECK (cached_tokens <= prompt_tokens),
  CHECK (reasoning_tokens <= completion_tokens)
) PARTITION BY RANGE (created_at);

CREATE INDEX traces_created_idx ON obs.traces (created_at);
CREATE INDEX traces_team_created_idx ON obs.traces (team_id, created_at);
CREATE INDEX traces_status_created_idx ON obs.traces (status, created_at);
CREATE INDEX traces_trace_idx ON obs.traces (trace_id);
CREATE INDEX traces_session_idx ON obs.traces (session_id) WHERE session_id IS NOT NULL;

-- -------------------------------------------------------- provider attempts ---
-- One row per provider attempt. A provider's REAL error rate must count the
-- failures a fallback rescued: those never show as the trace's provider.
CREATE TABLE obs.trace_attempts (
  request_id      text             NOT NULL,
  created_at      timestamptz      NOT NULL,              -- the trace's, so same partition
  attempt_no      smallint         NOT NULL CHECK (attempt_no >= 1),
  team_id         uuid,
  provider        text             NOT NULL,
  model           text             NOT NULL,
  outcome         text             NOT NULL,              -- ok, chaos, budget, timeout, server, ...
  http_status     smallint         CHECK (http_status BETWEEN 100 AND 599),
  retry_after_ms  integer          CHECK (retry_after_ms >= 0),
  duration_ms     double precision NOT NULL CHECK (duration_ms >= 0),
  retry           boolean          NOT NULL,
  PRIMARY KEY (request_id, attempt_no, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX trace_attempts_model_created_idx
  ON obs.trace_attempts (provider, model, created_at);

-- -------------------------------------------------------------- agent spans ---
-- Spans the reference agent writes for its own work (the agent turn, each
-- tool call), Phase 10. Its LLM calls are NOT repeated here: each one is a
-- gateway request with its own row in obs.traces (same trace_id, parent =
-- the agent span). A waterfall is traces + spans of one trace_id.
CREATE TABLE obs.trace_spans (
  trace_id        text             NOT NULL CHECK (trace_id ~ '^[0-9a-f]{32}$'),
  span_id         text             NOT NULL CHECK (span_id ~ '^[0-9a-f]{16}$'),
  parent_span_id  text             CHECK (parent_span_id ~ '^[0-9a-f]{16}$'),
  created_at      timestamptz      NOT NULL,              -- span start
  session_id      text,
  team_id         uuid,
  name            text             NOT NULL,
  kind            text             NOT NULL CHECK (kind IN ('agent', 'tool')),
  status          text             NOT NULL CHECK (status IN ('ok', 'error')),
  duration_ms     double precision NOT NULL CHECK (duration_ms >= 0),
  attrs           jsonb            NOT NULL DEFAULT '{}',
  PRIMARY KEY (trace_id, span_id, created_at)
) PARTITION BY RANGE (created_at);

CREATE INDEX trace_spans_session_idx ON obs.trace_spans (session_id) WHERE session_id IS NOT NULL;

-- ---------------------------------------------------------- minute rollups ---
-- Metrics at 100% (§10.5), cheap to query for any window. Latency
-- histograms use the fixed log-scale buckets of @tomato/core
-- (latency-histogram.ts, 164 buckets): they add up element by element, so a
-- window's p50/p95/p99 comes from the merged buckets (§10.4).
-- Dimensions are NOT NULL (primary key): '' = none, and the nil UUID is the
-- team of requests that failed authentication.
CREATE TABLE obs.metrics_rollup_1m (
  minute             timestamptz      NOT NULL CHECK (extract(epoch FROM minute)::bigint % 60 = 0),
  team_id            uuid             NOT NULL,
  provider           text             NOT NULL,
  model              text             NOT NULL,
  route              text             NOT NULL,
  requests           integer          NOT NULL CHECK (requests >= 0),
  successes          integer          NOT NULL CHECK (successes >= 0),
  errors_4xx         integer          NOT NULL CHECK (errors_4xx >= 0),   -- 4xx except 429
  errors_429         integer          NOT NULL CHECK (errors_429 >= 0),
  errors_5xx         integer          NOT NULL CHECK (errors_5xx >= 0),
  client_aborted     integer          NOT NULL CHECK (client_aborted >= 0),
  fallbacks          integer          NOT NULL CHECK (fallbacks >= 0),
  streams            integer          NOT NULL CHECK (streams >= 0),
  usage_estimated    integer          NOT NULL CHECK (usage_estimated >= 0),
  prompt_tokens      bigint           NOT NULL CHECK (prompt_tokens >= 0),
  completion_tokens  bigint           NOT NULL CHECK (completion_tokens >= 0),
  cost_inr           numeric(28,16)   NOT NULL CHECK (cost_inr >= 0),
  latency_sum_ms     double precision NOT NULL CHECK (latency_sum_ms >= 0),
  latency_hist       integer[]        NOT NULL CHECK (cardinality(latency_hist) = 164),
  ttft_hist          integer[]        NOT NULL CHECK (cardinality(ttft_hist) = 164),
  overhead_hist      integer[]        NOT NULL CHECK (cardinality(overhead_hist) = 164),
  PRIMARY KEY (minute, team_id, provider, model, route)
);

CREATE INDEX metrics_rollup_1m_team_minute_idx ON obs.metrics_rollup_1m (team_id, minute);

-- Element-wise sum of two count arrays of the same length (rollup UPSERTs).
CREATE FUNCTION obs.add_counts(a integer[], b integer[])
RETURNS integer[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
AS $$
  SELECT array_agg(x + y ORDER BY i)
    FROM unnest(a, b) WITH ORDINALITY AS t(x, y, i)
$$;

-- ------------------------------------------------------- partition upkeep ---
-- Creates the day's partition of each partitioned table, if missing.
-- Creating a partition locks the parent table, so existing partitions are
-- skipped without locking anything. Two workers may still race to create
-- the same one: an advisory lock (held until the end of the transaction)
-- makes the second wait, and "already exists" then counts as done. (A
-- re-check after the lock is not enough: inside one function call the
-- catalog lookup can still miss the table the other worker just created.)
CREATE FUNCTION obs.ensure_day_partitions(day date)
RETURNS integer                                          -- partitions created
LANGUAGE plpgsql
AS $$
DECLARE
  parent  text;
  part    text;
  created integer := 0;
BEGIN
  FOREACH parent IN ARRAY ARRAY['traces', 'trace_attempts', 'trace_spans'] LOOP
    part := parent || '_' || to_char(day, 'YYYYMMDD');
    IF to_regclass(format('obs.%I', part)) IS NULL THEN
      PERFORM pg_advisory_xact_lock(727002);
      BEGIN
        EXECUTE format(
          'CREATE TABLE obs.%I PARTITION OF obs.%I FOR VALUES FROM (%L) TO (%L)',
          part, parent,
          (day::timestamp AT TIME ZONE 'UTC'),
          ((day + 1)::timestamp AT TIME ZONE 'UTC'));
        created := created + 1;
      EXCEPTION WHEN duplicate_table THEN
        NULL;                                            -- another worker created it
      END;
    END IF;
  END LOOP;
  RETURN created;
END;
$$;

-- Drops every daily partition of a day before `cutoff` (retention).
CREATE FUNCTION obs.drop_partitions_before(cutoff date)
RETURNS integer                                          -- partitions dropped
LANGUAGE plpgsql
AS $$
DECLARE
  part    text;
  dropped integer := 0;
BEGIN
  PERFORM pg_advisory_xact_lock(727002);
  FOR part IN
    SELECT child.relname
      FROM pg_inherits i
      JOIN pg_class child  ON child.oid = i.inhrelid
      JOIN pg_class parent ON parent.oid = i.inhparent
      JOIN pg_namespace ns ON ns.oid = parent.relnamespace
     WHERE ns.nspname = 'obs'
       AND parent.relname IN ('traces', 'trace_attempts', 'trace_spans')
       AND child.relname ~ '_[0-9]{8}$'
       AND to_date(right(child.relname, 8), 'YYYYMMDD') < cutoff
  LOOP
    EXECUTE format('DROP TABLE obs.%I', part);
    dropped := dropped + 1;
  END LOOP;
  RETURN dropped;
END;
$$;

-- Partitions from yesterday to two days ahead (UTC), so the tables are
-- usable at once; the trace worker keeps creating them ahead of time.
SELECT obs.ensure_day_partitions((now() AT TIME ZONE 'UTC')::date + offset_days)
  FROM generate_series(-1, 2) AS offset_days;
