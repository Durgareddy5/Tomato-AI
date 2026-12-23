import type { Queryable } from '@tomato/db';
import type { OrderStatus } from '../policy/refund-policy';

/**
 * Every query of the refund application (infra/migrations/012_refund_app.sql).
 * Functions take a Queryable, so a tool can run several of them in one
 * transaction (a client) or alone (the pool).
 */

export interface CustomerRow {
  id: string;
  email: string;
  name: string;
  phone: string;
}

export interface OrderItem {
  name: string;
  qty: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  items: OrderItem[];
  category: string;
  amount_inr: string;
  final_sale: boolean;
  status: OrderStatus;
  ordered_at: Date;
  delivered_at: Date | null;
}

export type RefundStatus = 'completed' | 'pending_human_approval';

export interface RefundRow {
  id: string;
  order_id: string;
  customer_id: string;
  amount_inr: string;
  kind: 'refund' | 'cancel_and_refund';
  status: RefundStatus;
  payment_ref: string | null;
  ticket_id: string | null;
  created_at: Date;
}

export interface TicketRow {
  id: string;
  order_id: string;
  kind: 'refund_approval' | 'escalation';
  reason: string;
  status: 'open' | 'closed';
  created_at: Date;
}

export type NotificationTemplate = 'refund_approved' | 'refund_rejected' | 'escalated';

export interface NotificationRow {
  id: string;
  order_id: string;
  template: NotificationTemplate;
  recipient: string;
  body: string;
  note: string | null;
  sent_at: Date;
}

export type ActionDecision =
  'executed' | 'invalid' | 'unknown_tool' | 'duplicate' | 'limit' | 'error';

export interface AgentActionInput {
  id: string;
  conversationId: string;
  turn: number;
  customerId: string;
  tool: string;
  toolCallId: string;
  args: unknown;
  decision: ActionDecision;
  result: unknown;
  traceId: string | null;
  requestId: string | null;
  durationMs: number;
}

const ORDER_COLUMNS = `id, customer_id, items, category, amount_inr, final_sale, status, ordered_at, delivered_at`;
const REFUND_COLUMNS = `id, order_id, customer_id, amount_inr, kind, status, payment_ref, ticket_id, created_at`;

export const refundRepository = {
  // ---------------------------------------------------------- customers ---
  async customerForLogin(db: Queryable, email: string) {
    const { rows } = await db.query<CustomerRow & { password_hash: string }>(
      `SELECT id, email, name, phone, password_hash FROM refund.customers WHERE email = $1`,
      [email],
    );
    return rows[0];
  },

  async customer(db: Queryable, id: string) {
    const { rows } = await db.query<CustomerRow>(
      `SELECT id, email, name, phone FROM refund.customers WHERE id = $1`,
      [id],
    );
    return rows[0];
  },

  /**
   * Locks the customer's row for the rest of the transaction: refunds of one
   * customer are decided one at a time, so two orders refunded at once
   * cannot both slip under the "3 refunds in 90 days" rule.
   */
  async lockCustomer(db: Queryable, id: string): Promise<boolean> {
    const { rowCount } = await db.query(`SELECT 1 FROM refund.customers WHERE id = $1 FOR UPDATE`, [
      id,
    ]);
    return rowCount === 1;
  },

  // ----------------------------------------------------------- sessions ---
  async createSession(db: Queryable, tokenHash: string, customerId: string, expiresAt: Date) {
    await db.query(
      `INSERT INTO refund.sessions (token_hash, customer_id, expires_at) VALUES ($1, $2, $3)`,
      [tokenHash, customerId, expiresAt],
    );
  },

  async sessionCustomer(db: Queryable, tokenHash: string, now: Date) {
    const { rows } = await db.query<CustomerRow>(
      `SELECT c.id, c.email, c.name, c.phone
         FROM refund.sessions s JOIN refund.customers c ON c.id = s.customer_id
        WHERE s.token_hash = $1 AND s.expires_at > $2`,
      [tokenHash, now],
    );
    return rows[0];
  },

  async deleteSession(db: Queryable, tokenHash: string) {
    await db.query(`DELETE FROM refund.sessions WHERE token_hash = $1`, [tokenHash]);
  },

  async deleteExpiredSessions(db: Queryable, now: Date): Promise<number> {
    const { rowCount } = await db.query(`DELETE FROM refund.sessions WHERE expires_at <= $1`, [
      now,
    ]);
    return rowCount ?? 0;
  },

  // ------------------------------------------------------------- orders ---
  /** The customer's orders, newest first, with the refund of each (for the chat UI). */
  async ordersOf(db: Queryable, customerId: string) {
    const { rows } = await db.query<
      OrderRow & { refund_status: RefundStatus | null; refund_amount_inr: string | null }
    >(
      `SELECT o.id, o.customer_id, o.items, o.category, o.amount_inr, o.final_sale, o.status,
              o.ordered_at, o.delivered_at, r.status AS refund_status, r.amount_inr AS refund_amount_inr
         FROM refund.orders o LEFT JOIN refund.refunds r ON r.order_id = o.id
        WHERE o.customer_id = $1
        ORDER BY o.ordered_at DESC, o.id`,
      [customerId],
    );
    return rows;
  },

  /**
   * One order, ONLY if it belongs to the customer: another customer's order
   * and an order that does not exist look exactly the same (undefined).
   * `lock` holds the row until the transaction ends.
   */
  async orderOf(db: Queryable, customerId: string, orderId: string, lock = false) {
    const { rows } = await db.query<OrderRow>(
      `SELECT ${ORDER_COLUMNS} FROM refund.orders WHERE id = $1 AND customer_id = $2
       ${lock ? 'FOR UPDATE' : ''}`,
      [orderId, customerId],
    );
    return rows[0];
  },

  async markCancelled(db: Queryable, orderId: string) {
    await db.query(
      `UPDATE refund.orders SET status = 'cancelled' WHERE id = $1 AND status IN ('placed', 'shipped')`,
      [orderId],
    );
  },

  // ------------------------------------------------------------ refunds ---
  async refundOf(db: Queryable, orderId: string) {
    const { rows } = await db.query<RefundRow>(
      `SELECT ${REFUND_COLUMNS} FROM refund.refunds WHERE order_id = $1`,
      [orderId],
    );
    return rows[0];
  },

  /** The customer's refunds created since `since`, other orders only. */
  async recentRefundCount(db: Queryable, customerId: string, since: Date, exceptOrderId: string) {
    const { rows } = await db.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM refund.refunds
        WHERE customer_id = $1 AND created_at >= $2 AND order_id <> $3`,
      [customerId, since, exceptOrderId],
    );
    return rows[0]?.n ?? 0;
  },

  /** The refund, or undefined if the order already has one (the unique order_id). */
  async insertRefund(
    db: Queryable,
    r: Omit<RefundRow, 'created_at' | 'payment_ref' | 'ticket_id'> & {
      payment_ref: string | null;
      ticket_id: string | null;
    },
  ) {
    const { rows } = await db.query<RefundRow>(
      `INSERT INTO refund.refunds (id, order_id, customer_id, amount_inr, kind, status, payment_ref, ticket_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (order_id) DO NOTHING
       RETURNING ${REFUND_COLUMNS}`,
      [r.id, r.order_id, r.customer_id, r.amount_inr, r.kind, r.status, r.payment_ref, r.ticket_id],
    );
    return rows[0];
  },

  // ------------------------------------------------------------ tickets ---
  async openTicket(db: Queryable, orderId: string) {
    const { rows } = await db.query<TicketRow>(
      `SELECT id, order_id, kind, reason, status, created_at
         FROM refund.tickets WHERE order_id = $1 AND status = 'open'`,
      [orderId],
    );
    return rows[0];
  },

  /** The new ticket, or undefined if the order already has an open one. */
  async insertTicket(
    db: Queryable,
    t: { id: string; orderId: string; customerId: string; kind: TicketRow['kind']; reason: string },
  ) {
    const { rows } = await db.query<TicketRow>(
      `INSERT INTO refund.tickets (id, order_id, customer_id, kind, reason)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (order_id) WHERE status = 'open' DO NOTHING
       RETURNING id, order_id, kind, reason, status, created_at`,
      [t.id, t.orderId, t.customerId, t.kind, t.reason],
    );
    return rows[0];
  },

  // ------------------------------------------------------ notifications ---
  /** The new notification, or undefined if this template was already sent for the order. */
  async insertNotification(
    db: Queryable,
    n: {
      id: string;
      orderId: string;
      customerId: string;
      template: NotificationTemplate;
      recipient: string;
      body: string;
      note: string | null;
    },
  ) {
    const { rows } = await db.query<NotificationRow>(
      `INSERT INTO refund.notifications (id, order_id, customer_id, template, recipient, body, note)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (order_id, template) DO NOTHING
       RETURNING id, order_id, template, recipient, body, note, sent_at`,
      [n.id, n.orderId, n.customerId, n.template, n.recipient, n.body, n.note],
    );
    return rows[0];
  },

  // ------------------------------------------------------ agent actions ---
  async insertAction(db: Queryable, a: AgentActionInput) {
    await db.query(
      `INSERT INTO refund.agent_actions
         (id, conversation_id, turn, customer_id, tool, tool_call_id, args, decision, result,
          trace_id, request_id, duration_ms)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [
        a.id,
        a.conversationId,
        a.turn,
        a.customerId,
        a.tool,
        a.toolCallId,
        JSON.stringify(a.args ?? null),
        a.decision,
        JSON.stringify(a.result ?? null),
        a.traceId,
        a.requestId,
        a.durationMs,
      ],
    );
  },
};
