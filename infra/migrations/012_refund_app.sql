-- 012_refund_app.sql
-- The mock business application behind the reference refund agent
-- (docs/ARCHITECTURE.md §12, §13.6). Only the refund agent uses this
-- schema: it stands in for a separate company's own system.
--
-- The rules that protect money are enforced here as well as in code:
-- one refund per order (unique order_id), one open ticket per order, one
-- notification per order and template, and an append-only audit of every
-- tool call the model proposed.

-- ------------------------------------------------------------ customers ---
-- Real PII lives only here. Tools read it on the server side; it is never
-- part of a tool argument the model can choose.
CREATE TABLE refund.customers (
  id             uuid        PRIMARY KEY,
  email          text        NOT NULL UNIQUE CHECK (email = lower(email) AND char_length(email) <= 254),
  name           text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  phone          text        NOT NULL CHECK (char_length(phone) BETWEEN 1 AND 20),
  -- scrypt$N$r$p$salt$hash (@tomato/core passwords.ts)
  password_hash  text        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now()
);

-- A signed-in browser. The cookie holds a random token; only its SHA-256 is
-- stored, so a database dump cannot be used to sign in, and signing out
-- deletes the row (the session ends at once, unlike a self-contained token).
CREATE TABLE refund.sessions (
  token_hash   text        PRIMARY KEY CHECK (token_hash ~ '^[0-9a-f]{64}$'),
  customer_id  uuid        NOT NULL REFERENCES refund.customers (id) ON DELETE CASCADE,
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  CHECK (expires_at > created_at)
);
CREATE INDEX sessions_expires_idx ON refund.sessions (expires_at);

-- --------------------------------------------------------------- orders ---
-- placed -> shipped -> delivered, or cancelled before delivery. A refund
-- does not change the status: refunds says what was refunded.
CREATE TABLE refund.orders (
  id            text          PRIMARY KEY CHECK (id ~ '^TMT-[0-9]{4,10}$'),
  customer_id   uuid          NOT NULL REFERENCES refund.customers (id),
  items         jsonb         NOT NULL CHECK (jsonb_typeof(items) = 'array' AND jsonb_array_length(items) >= 1),
  category      text          NOT NULL CHECK (char_length(category) BETWEEN 1 AND 50),
  amount_inr    numeric(12,2) NOT NULL CHECK (amount_inr > 0),
  final_sale    boolean       NOT NULL DEFAULT false,
  status        text          NOT NULL CHECK (status IN ('placed', 'shipped', 'delivered', 'cancelled')),
  ordered_at    timestamptz   NOT NULL,
  delivered_at  timestamptz,
  CHECK ((status = 'delivered') = (delivered_at IS NOT NULL)),
  CHECK (delivered_at IS NULL OR delivered_at >= ordered_at)
);
CREATE INDEX orders_customer_idx ON refund.orders (customer_id, ordered_at DESC);

-- -------------------------------------------------------------- tickets ---
-- Work for a human: approving a large refund, or reviewing an escalation.
CREATE TABLE refund.tickets (
  id           uuid        PRIMARY KEY,
  order_id     text        NOT NULL REFERENCES refund.orders (id),
  customer_id  uuid        NOT NULL REFERENCES refund.customers (id),
  kind         text        NOT NULL CHECK (kind IN ('refund_approval', 'escalation')),
  reason       text        NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
  status       text        NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
  created_at   timestamptz NOT NULL DEFAULT now()
);
-- At most one open ticket per order: asking twice finds the first one.
CREATE UNIQUE INDEX tickets_one_open_per_order ON refund.tickets (order_id) WHERE status = 'open';

-- -------------------------------------------------------------- refunds ---
-- The unique order_id is the database-level guarantee against paying an
-- order back twice, whatever the agent (or two agents at once) does.
-- kind: refund (delivered) or cancel_and_refund (not delivered yet).
-- status: completed (paid back by the mock payment system), or
-- pending_human_approval (above the auto-approve limit: a ticket says why).
CREATE TABLE refund.refunds (
  id           uuid          PRIMARY KEY,
  order_id     text          NOT NULL UNIQUE REFERENCES refund.orders (id),
  customer_id  uuid          NOT NULL REFERENCES refund.customers (id),
  amount_inr   numeric(12,2) NOT NULL CHECK (amount_inr > 0),
  kind         text          NOT NULL CHECK (kind IN ('refund', 'cancel_and_refund')),
  status       text          NOT NULL CHECK (status IN ('completed', 'pending_human_approval')),
  payment_ref  text          CHECK (payment_ref IS NULL OR char_length(payment_ref) <= 64),
  ticket_id    uuid          REFERENCES refund.tickets (id),
  created_at   timestamptz   NOT NULL DEFAULT now(),
  CHECK ((status = 'completed') = (payment_ref IS NOT NULL)),
  CHECK ((status = 'pending_human_approval') = (ticket_id IS NOT NULL))
);
-- "3 or more refunds in 90 days" counts a customer's recent rows.
CREATE INDEX refunds_customer_idx ON refund.refunds (customer_id, created_at DESC);

-- -------------------------------------------------------- notifications ---
-- The mock email outbox. The recipient is copied from customers when the
-- message is written, never taken from the model; the body is a fixed
-- template filled by the system, plus the model's short note.
CREATE TABLE refund.notifications (
  id           uuid        PRIMARY KEY,
  order_id     text        NOT NULL REFERENCES refund.orders (id),
  customer_id  uuid        NOT NULL REFERENCES refund.customers (id),
  template     text        NOT NULL CHECK (template IN ('refund_approved', 'refund_rejected', 'escalated')),
  channel      text        NOT NULL DEFAULT 'email' CHECK (channel IN ('email')),
  recipient    text        NOT NULL,
  body         text        NOT NULL CHECK (char_length(body) <= 2000),
  note         text        CHECK (note IS NULL OR char_length(note) <= 300),
  sent_at      timestamptz NOT NULL DEFAULT now(),
  -- One message per order and template: a repeated call sends nothing new.
  UNIQUE (order_id, template)
);

-- -------------------------------------------------------- conversations ---
-- The chat history is kept here, server side: the browser sends only the
-- new user message, so it can never put words in the assistant's (or a
-- tool's) mouth. busy_until marks a turn in progress: one turn at a time
-- per conversation (a stale mark, from a crashed agent, expires).
CREATE TABLE refund.conversations (
  id           uuid        PRIMARY KEY,
  customer_id  uuid        NOT NULL REFERENCES refund.customers (id),
  turns        integer     NOT NULL DEFAULT 0 CHECK (turns >= 0),
  busy_until   timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX conversations_customer_idx ON refund.conversations (customer_id, updated_at DESC);

CREATE TRIGGER conversations_touch_updated_at
  BEFORE UPDATE ON refund.conversations
  FOR EACH ROW EXECUTE FUNCTION platform.touch_updated_at();

-- Every message of a conversation, in order: body is the OpenAI chat message
-- exactly as it is sent back to the model (user, assistant with or without
-- tool_calls, tool). meta, on a turn's final answer: the grounded status,
-- what the model claimed, whether the claim was overridden, the trace id.
CREATE TABLE refund.messages (
  conversation_id  uuid        NOT NULL REFERENCES refund.conversations (id),
  seq              integer     NOT NULL CHECK (seq >= 1),
  turn             integer     NOT NULL CHECK (turn >= 1),
  role             text        NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  body             jsonb       NOT NULL CHECK (jsonb_typeof(body) = 'object'),
  meta             jsonb,
  created_at       timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (conversation_id, seq)
);

CREATE TRIGGER messages_append_only
  BEFORE UPDATE OR DELETE ON refund.messages
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();

-- -------------------------------------------------------- agent_actions ---
-- The audit (§12.5): every tool call the model proposed, what the
-- application decided, and what came back, with the gateway trace and
-- request that proposed it. Append-only.
-- decision: executed (the handler ran; result says what it found or did),
-- invalid (the arguments failed validation), unknown_tool, duplicate (the
-- same tool_call_id again in one turn: not run twice), limit (over the
-- turn's tool-call bound: not run), error (the handler failed).
CREATE TABLE refund.agent_actions (
  id               uuid             PRIMARY KEY,
  conversation_id  uuid             NOT NULL REFERENCES refund.conversations (id),
  turn             integer          NOT NULL CHECK (turn >= 1),
  customer_id      uuid             NOT NULL REFERENCES refund.customers (id),
  tool             text             NOT NULL CHECK (char_length(tool) BETWEEN 1 AND 64),
  tool_call_id     text             NOT NULL CHECK (char_length(tool_call_id) BETWEEN 1 AND 128),
  args             jsonb            NOT NULL,
  decision         text             NOT NULL CHECK (decision IN ('executed', 'invalid', 'unknown_tool', 'duplicate', 'limit', 'error')),
  result           jsonb            NOT NULL,
  trace_id         text             CHECK (trace_id IS NULL OR trace_id ~ '^[0-9a-f]{32}$'),
  request_id       text             CHECK (request_id IS NULL OR char_length(request_id) <= 128),
  duration_ms      double precision NOT NULL CHECK (duration_ms >= 0),
  at               timestamptz      NOT NULL DEFAULT now()
);
-- The same call id twice in one turn is run once (the second is recorded as duplicate).
CREATE UNIQUE INDEX agent_actions_executed_call
  ON refund.agent_actions (conversation_id, turn, tool_call_id) WHERE decision <> 'duplicate';
CREATE INDEX agent_actions_conversation_idx ON refund.agent_actions (conversation_id, at);

CREATE TRIGGER agent_actions_append_only
  BEFORE UPDATE OR DELETE ON refund.agent_actions
  FOR EACH ROW EXECUTE FUNCTION platform.forbid_mutation();
