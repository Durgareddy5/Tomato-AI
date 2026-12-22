-- 010_semantic_cache.sql
-- The semantic cache (docs/ARCHITECTURE.md §9, §13.3): team defaults, the
-- per-route rules that opt a route in, the cache entries, and what the cache
-- did to each request in the traces and rollups.

-- --------------------------------------------------------- team defaults ---
-- The bounds are repeated in @tomato/core (cache/cache-policy.ts). A change
-- to any team_policies column moves its updated_at (touch trigger), and that
-- time is part of every cache fingerprint (§9.6): a policy change makes the
-- team's older entries unreachable at once; they expire on their own.
ALTER TABLE platform.team_policies
  -- Off = no request of the team is cached, whatever the routes say.
  ADD COLUMN cache_enabled            boolean          NOT NULL DEFAULT true,
  -- Cosine similarity a semantic match needs; never below 0.90 (§9.4).
  ADD COLUMN default_cache_threshold  double precision NOT NULL DEFAULT 0.95
                                      CHECK (default_cache_threshold BETWEEN 0.90 AND 1),
  -- How long an entry is served: 1 minute to 7 days, 1 hour by default.
  ADD COLUMN default_cache_ttl_s      integer          NOT NULL DEFAULT 3600
                                      CHECK (default_cache_ttl_s BETWEEN 60 AND 604800);

-- ------------------------------------------------------------ cache rules ---
-- Caching is opt-in per route (§9.1). Lookup: (team, route) -> (team, '*')
-- -> not cached. `route` is an X-Tomato-Route value (same pattern as the
-- gateway accepts) or '*', the team's rule for every route without its own.
-- NULL threshold / ttl = the team default.
CREATE TABLE platform.cache_rules (
  team_id     uuid             NOT NULL REFERENCES platform.team_policies (team_id) ON DELETE CASCADE,
  route       text             NOT NULL CHECK (route = '*' OR route ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),
  scope       text             NOT NULL CHECK (scope IN ('none', 'team', 'user')),
  threshold   double precision CHECK (threshold BETWEEN 0.90 AND 1),
  ttl_s       integer          CHECK (ttl_s BETWEEN 60 AND 604800),
  created_at  timestamptz      NOT NULL DEFAULT now(),
  updated_at  timestamptz      NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, route)
);

CREATE TRIGGER cache_rules_touch_updated_at
  BEFORE UPDATE ON platform.cache_rules
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- ---------------------------------------------------------- cache entries ---
-- One cached answer. Written by the gateway after the response was sent,
-- read by the gateway; deleted when expired (trace worker) or purged.
--
-- fingerprint: sha256 of everything the answer depends on except the last
-- user message (team, scope, user, model, policy versions, earlier
-- messages, parameters; §9.2). exact_key: sha256 of fingerprint + the
-- normalized last user message. Both already contain the team, so a lookup
-- can never match another team's entry; team_id is filtered as well.
-- The similarity search is exact (every entry of the fingerprint is
-- compared, through the btree index below), not approximate: a filtered
-- HNSW search can return fewer matches than exist. HNSW with iterative scans
-- is the path if one fingerprint ever holds tens of thousands of entries.
CREATE TABLE platform.semantic_cache (
  id                 uuid        PRIMARY KEY,
  team_id            uuid        NOT NULL REFERENCES platform.teams (id) ON DELETE CASCADE,
  scope              text        NOT NULL CHECK (scope IN ('team', 'user')),
  -- sha256 of (team, end-user id) for `user` scope; the id itself is never stored.
  user_hash          bytea       CHECK (octet_length(user_hash) = 32),
  fingerprint        bytea       NOT NULL CHECK (octet_length(fingerprint) = 32),
  exact_key          bytea       NOT NULL UNIQUE CHECK (octet_length(exact_key) = 32),
  -- The question as sent upstream (never PII: such requests are not cached).
  query_text         text        NOT NULL CHECK (length(query_text) BETWEEN 1 AND 4000),
  -- NULL for a short query: served by exact match only (§9.4).
  embedding          vector(768),
  content            text        NOT NULL CHECK (length(content) BETWEEN 1 AND 100000),
  provider           text        NOT NULL,
  model              text        NOT NULL,
  -- A hit is refused to a client whose output cap is smaller than this.
  completion_tokens  integer     NOT NULL CHECK (completion_tokens >= 0),
  hits               integer     NOT NULL DEFAULT 0 CHECK (hits >= 0),
  created_at         timestamptz NOT NULL,
  expires_at         timestamptz NOT NULL,
  CHECK ((scope = 'user') = (user_hash IS NOT NULL)),
  CHECK (expires_at > created_at)
);

CREATE INDEX semantic_cache_lookup_idx
  ON platform.semantic_cache (team_id, fingerprint, expires_at);
-- The expiry sweep.
CREATE INDEX semantic_cache_expires_idx ON platform.semantic_cache (expires_at);

-- ---------------------------------------------------------- blocked topics ---
-- Topic embeddings live in Redis, keyed by the hash of the model and text
-- (§8.3, §13.7): the gateway computes one the first time it needs it and
-- never writes configuration. The placeholder column is not used.
ALTER TABLE platform.blocked_topics DROP COLUMN embedding;

-- ------------------------------------------------------------------ traces ---
ALTER TABLE obs.traces
  -- hit | miss | bypass (the request could not be cached: cache_reason says why).
  ADD COLUMN cache_decision      text    CHECK (cache_decision IN ('hit', 'miss', 'bypass')),
  ADD COLUMN cache_reason        text,
  ADD COLUMN cache_layer         text    CHECK (cache_layer IN ('exact', 'semantic')),
  -- Best similarity found (on a miss too): for tuning the threshold.
  ADD COLUMN cache_similarity    real    CHECK (cache_similarity BETWEEN -1 AND 1),
  -- What happened to the similarity search: searched, short_query, embed_unavailable, …
  ADD COLUMN cache_semantic      text,
  -- stored | rejected (cache_write_reason says why), after a miss.
  ADD COLUMN cache_write         text    CHECK (cache_write IN ('stored', 'rejected')),
  ADD COLUMN cache_write_reason  text,
  -- semantic: the embedding check ran; phrase_only: it could not (§8.3).
  ADD COLUMN topic_check         text    CHECK (topic_check IN ('semantic', 'phrase_only')),
  ADD COLUMN topic_similarity    real    CHECK (topic_similarity BETWEEN -1 AND 1),
  -- The request's embedding call, charged as its own ledger row (kind embedding).
  ADD COLUMN embedding_tokens    integer CHECK (embedding_tokens >= 0),
  ADD COLUMN embedding_cost_inr  numeric(28,16) CHECK (embedding_cost_inr >= 0);

ALTER TABLE obs.metrics_rollup_1m
  ADD COLUMN cache_hits    integer NOT NULL DEFAULT 0 CHECK (cache_hits >= 0),
  ADD COLUMN cache_misses  integer NOT NULL DEFAULT 0 CHECK (cache_misses >= 0);
