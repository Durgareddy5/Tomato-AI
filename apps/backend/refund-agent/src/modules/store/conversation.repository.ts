import type { Queryable } from '@tomato/db';

/**
 * Conversations and their messages (refund.conversations, refund.messages).
 *
 * The history is the server's: the browser sends only the new user text,
 * so it can never put words in the assistant's (or a tool's) mouth. A turn
 * claims the conversation (busy_until), so two browser tabs cannot run two
 * turns at once on one history; a turn's messages are written together at
 * its end, so a stored history is always a valid sequence (every tool call
 * answered by its tool message).
 */

/** An OpenAI chat message as stored and sent back to the model. */
export type StoredMessage = Record<string, unknown> & { role: 'user' | 'assistant' | 'tool' };

export interface FinalMeta {
  status: string;
  claimedStatus: string | null;
  overridden: boolean;
  overrideReason: string | null;
  traceId: string;
  stopReason: string;
}

export interface NewMessage {
  turn: number;
  body: StoredMessage;
  meta?: FinalMeta;
}

export type ClaimResult =
  { ok: true; turn: number } | { ok: false; reason: 'not_found' | 'busy' | 'full' };

export const conversationRepository = {
  async create(db: Queryable, id: string, customerId: string) {
    await db.query(`INSERT INTO refund.conversations (id, customer_id) VALUES ($1, $2)`, [
      id,
      customerId,
    ]);
  },

  async exists(db: Queryable, id: string, customerId: string): Promise<boolean> {
    const { rowCount } = await db.query(
      `SELECT 1 FROM refund.conversations WHERE id = $1 AND customer_id = $2`,
      [id, customerId],
    );
    return rowCount === 1;
  },

  /**
   * Starts a turn: takes the conversation until `busyUntil` (a crashed
   * agent's claim expires) and returns the turn number. The number is
   * spent even if the turn fails, so a retried turn never shares audit
   * rows with a failed one.
   */
  async claimTurn(
    db: Queryable,
    id: string,
    customerId: string,
    busyUntil: Date,
    now: Date,
    maxTurns: number,
  ): Promise<ClaimResult> {
    const { rows } = await db.query<{ turns: number }>(
      `UPDATE refund.conversations SET turns = turns + 1, busy_until = $3
        WHERE id = $1 AND customer_id = $2
          AND (busy_until IS NULL OR busy_until < $4)
          AND turns < $5
        RETURNING turns`,
      [id, customerId, busyUntil, now, maxTurns],
    );
    if (rows[0]) return { ok: true, turn: rows[0].turns };
    const { rows: found } = await db.query<{ turns: number; busy: boolean }>(
      `SELECT turns, (busy_until IS NOT NULL AND busy_until >= $3) AS busy
         FROM refund.conversations WHERE id = $1 AND customer_id = $2`,
      [id, customerId, now],
    );
    const row = found[0];
    if (!row) return { ok: false, reason: 'not_found' };
    return { ok: false, reason: row.busy ? 'busy' : 'full' };
  },

  /** Ends a turn (whatever happened): the conversation is free again. */
  async release(db: Queryable, id: string) {
    await db.query(`UPDATE refund.conversations SET busy_until = NULL WHERE id = $1`, [id]);
  },

  /** The messages the model sees, oldest first: the last `limit`, starting at a user message. */
  async history(db: Queryable, id: string, limit: number): Promise<StoredMessage[]> {
    const { rows } = await db.query<{ body: StoredMessage }>(
      `SELECT body FROM (
         SELECT seq, body FROM refund.messages WHERE conversation_id = $1
          ORDER BY seq DESC LIMIT $2
       ) recent ORDER BY seq`,
      [id, limit],
    );
    const messages = rows.map((r) => r.body);
    // A cut in the middle of a turn would start with an assistant or tool
    // message whose context is gone: start at the first user message.
    const firstUser = messages.findIndex((m) => m.role === 'user');
    return firstUser < 0 ? [] : messages.slice(firstUser);
  },

  async append(db: Queryable, id: string, messages: readonly NewMessage[]) {
    if (messages.length === 0) return;
    const { rows } = await db.query<{ next: number }>(
      `SELECT coalesce(max(seq), 0) + 1 AS next FROM refund.messages WHERE conversation_id = $1`,
      [id],
    );
    let seq = rows[0]!.next;
    const params: unknown[] = [];
    const tuples = messages.map((m) => {
      params.push(
        id,
        seq++,
        m.turn,
        m.body.role,
        JSON.stringify(m.body),
        m.meta ? JSON.stringify(m.meta) : null,
      );
      const n = params.length;
      return `($${n - 5}, $${n - 4}, $${n - 3}, $${n - 2}, $${n - 1}, $${n})`;
    });
    await db.query(
      `INSERT INTO refund.messages (conversation_id, seq, turn, role, body, meta) VALUES ${tuples.join(', ')}`,
      params,
    );
  },

  /** For the chat UI: what the customer said, the final answers, and each turn's tool calls. */
  async transcript(db: Queryable, id: string) {
    const [messages, actions] = await Promise.all([
      db.query<{
        seq: number;
        turn: number;
        role: string;
        content: string | null;
        meta: FinalMeta | null;
        created_at: Date;
      }>(
        `SELECT seq, turn, role, body->>'content' AS content, meta, created_at
           FROM refund.messages
          WHERE conversation_id = $1 AND (role = 'user' OR meta IS NOT NULL)
          ORDER BY seq`,
        [id],
      ),
      db.query<{ turn: number; tool: string; decision: string; ok: boolean | null; at: Date }>(
        `SELECT turn, tool, decision, (result->>'ok')::boolean AS ok, at
           FROM refund.agent_actions WHERE conversation_id = $1 ORDER BY at, id`,
        [id],
      ),
    ]);
    return { messages: messages.rows, actions: actions.rows };
  },

  /** The customer's conversations, newest first. */
  async listOf(db: Queryable, customerId: string, limit: number) {
    const { rows } = await db.query<{ id: string; turns: number; updated_at: Date }>(
      `SELECT id, turns, updated_at FROM refund.conversations
        WHERE customer_id = $1 ORDER BY updated_at DESC LIMIT $2`,
      [customerId, limit],
    );
    return rows;
  },
};
