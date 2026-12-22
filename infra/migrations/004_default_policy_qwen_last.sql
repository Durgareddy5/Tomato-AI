-- 004_default_policy_qwen_last.sql
-- Groq lists qwen/qwen3.8-27b as a Preview model (may be removed at short
-- notice) and it is the most expensive model we route to. Make it the LAST
-- fallback of the platform default policy (decided 2026-12-22).
--
-- (policy_id, position) is the primary key, so the swap goes through a
-- temporary position. The migration runs in one transaction.

UPDATE platform.routing_policy_providers SET position = 100
 WHERE policy_id = '00000000-0000-7000-8000-000000000001' AND model = 'qwen/qwen3.8-27b';

UPDATE platform.routing_policy_providers SET position = 2
 WHERE policy_id = '00000000-0000-7000-8000-000000000001' AND model = 'gemini-3.5-flash-lite';

UPDATE platform.routing_policy_providers SET position = 3
 WHERE policy_id = '00000000-0000-7000-8000-000000000001' AND model = 'qwen/qwen3.8-27b';
