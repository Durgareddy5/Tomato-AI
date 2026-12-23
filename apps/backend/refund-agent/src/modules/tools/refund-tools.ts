import { withTransaction } from '@tomato/db';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { AUTO_APPROVE_LIMIT_PAISE, formatInr } from '../policy/refund-policy';
import {
  refundRepository,
  type CustomerRow,
  type NotificationTemplate,
  type OrderRow,
  type RefundRow,
} from '../store/refund.repository';
import { evaluateOrder } from './order-tools';
import {
  normalizeOrderId,
  orderIdArg,
  orderNotFound,
  type Tool,
  type ToolOutcome,
} from './tool-types';

const refundResult = (refund: RefundRow, created: boolean): ToolOutcome => ({
  result: {
    ok: true,
    order_id: refund.order_id,
    refund_id: refund.id,
    status: refund.status,
    kind: refund.kind,
    amount_inr: refund.amount_inr,
    ...(refund.ticket_id && { ticket_id: refund.ticket_id }),
    already_existed: !created,
    message: created
      ? refund.status === 'completed'
        ? 'Refund completed.'
        : 'The refund is above the automatic limit: it is waiting for approval by a person.'
      : 'This order already has this refund: nothing new was paid.',
  },
  effects: [
    {
      kind: 'refund',
      orderId: refund.order_id,
      status: refund.status,
      refundKind: refund.kind,
      amountInr: refund.amount_inr,
      created,
    },
  ],
});

const refused = (orderId: string, error: string, reason: string): ToolOutcome => ({
  result: { ok: false, order_id: orderId, error, reason },
  effects: [{ kind: 'refund_refused', orderId, reason }],
});

/**
 * initiate_refund: pays the order back through the (mock) payment system.
 *
 * Nothing here trusts the model or an earlier tool call (§12.3). In one
 * transaction, with the customer and the order locked:
 *   1. the order must be the session customer's (else "not found");
 *   2. an existing refund is returned as it is: idempotent, never twice
 *      (and the unique order_id makes that a database guarantee too);
 *   3. the eligibility token must be valid, unexpired, and issued for this
 *      order and this customer;
 *   4. the policy is evaluated AGAIN, now: the order may have changed
 *      since the check; the token's amount and action must still match;
 *   5. the amount paid is the one computed here; above the auto-approve
 *      limit nothing is paid: the refund waits for a person, with a ticket.
 */
export const initiateRefund: Tool<{ order_id: string; eligibility_token: string }> = {
  name: 'initiate_refund',
  args: z.object({ order_id: orderIdArg, eligibility_token: z.string().min(1).max(1000) }).strict(),
  async run(ctx, { order_id, eligibility_token }) {
    const id = normalizeOrderId(order_id);
    if (!id) return orderNotFound(order_id);
    return withTransaction(ctx.db, async (db) => {
      await refundRepository.lockCustomer(db, ctx.customerId);
      const order = await refundRepository.orderOf(db, ctx.customerId, id, true);
      if (!order) return orderNotFound(id);

      const existing = await refundRepository.refundOf(db, order.id);
      if (existing) return refundResult(existing, false);

      const now = ctx.now();
      const token = ctx.tokens.verify(eligibility_token, now.getTime());
      if (!token.ok) {
        return refused(
          order.id,
          'invalid_eligibility_token',
          token.reason === 'expired'
            ? 'The eligibility check has expired: check eligibility again.'
            : 'This is not an eligibility token issued for this order: check eligibility first.',
        );
      }
      if (token.claim.orderId !== order.id || token.claim.customerId !== ctx.customerId) {
        return refused(
          order.id,
          'invalid_eligibility_token',
          'This eligibility token was issued for a different order: check eligibility for this order.',
        );
      }

      const decision = await evaluateOrder(db, order, now);
      if (!decision.eligible || decision.refundableAmountInr === null) {
        return refused(order.id, 'not_eligible', decision.reason);
      }
      if (
        token.claim.amountInr !== decision.refundableAmountInr ||
        token.claim.action !== decision.action
      ) {
        return refused(
          order.id,
          'stale_eligibility',
          'The order changed since eligibility was checked: check eligibility again.',
        );
      }

      const kind = decision.action === 'cancel_and_refund' ? 'cancel_and_refund' : 'refund';
      let refund: RefundRow | undefined;
      if (decision.needsApproval) {
        const reason = `Refund of ₹${decision.refundableAmountInr} for ${order.id} is above the ₹${formatInr(AUTO_APPROVE_LIMIT_PAISE)} auto-approve limit.`;
        const ticket =
          (await refundRepository.insertTicket(db, {
            id: ctx.newId(),
            orderId: order.id,
            customerId: ctx.customerId,
            kind: 'refund_approval',
            reason,
          })) ?? (await refundRepository.openTicket(db, order.id));
        refund = await refundRepository.insertRefund(db, {
          id: ctx.newId(),
          order_id: order.id,
          customer_id: ctx.customerId,
          amount_inr: decision.refundableAmountInr,
          kind,
          status: 'pending_human_approval',
          payment_ref: null,
          ticket_id: ticket!.id,
        });
      } else {
        // The mock payment system: a real one would be called here with the
        // order id as its idempotency key.
        refund = await refundRepository.insertRefund(db, {
          id: ctx.newId(),
          order_id: order.id,
          customer_id: ctx.customerId,
          amount_inr: decision.refundableAmountInr,
          kind,
          status: 'completed',
          payment_ref: `pay_mock_${randomBytes(9).toString('base64url')}`,
          ticket_id: null,
        });
        if (refund && kind === 'cancel_and_refund') {
          await refundRepository.markCancelled(db, order.id);
        }
      }
      // Cannot be undefined with the order locked; the unique order_id is the backstop.
      if (!refund) return refundResult((await refundRepository.refundOf(db, order.id))!, false);
      return refundResult(refund, true);
    });
  },
};

/** escalate_to_human: a ticket for a person (one open ticket per order). */
export const escalateToHuman: Tool<{ order_id: string; reason: string }> = {
  name: 'escalate_to_human',
  args: z.object({ order_id: orderIdArg, reason: z.string().trim().min(1).max(500) }).strict(),
  async run(ctx, { order_id, reason }) {
    const id = normalizeOrderId(order_id);
    const order = id && (await refundRepository.orderOf(ctx.db, ctx.customerId, id));
    if (!order) return orderNotFound(id ?? order_id);
    const created = await refundRepository.insertTicket(ctx.db, {
      id: ctx.newId(),
      orderId: order.id,
      customerId: ctx.customerId,
      kind: 'escalation',
      reason,
    });
    const ticket = created ?? (await refundRepository.openTicket(ctx.db, order.id));
    if (!ticket) throw new Error(`no open ticket for ${order.id} after insert`);
    return {
      result: {
        ok: true,
        order_id: order.id,
        ticket_id: ticket.id,
        created: Boolean(created),
        message: created
          ? 'A support agent will review this order.'
          : 'This order already has an open ticket with a support agent.',
      },
      effects: [
        { kind: 'ticket', orderId: order.id, ticketId: ticket.id, created: Boolean(created) },
      ],
    };
  },
};

export const NOTIFICATION_TEMPLATES = ['refund_approved', 'refund_rejected', 'escalated'] as const;
const NOTE_MAX = 300;

/**
 * The model's note to the customer: short plain text. No links (a
 * prompt-injected model must not be able to mail the customer a phishing
 * URL from the shop's address) and no control characters.
 */
const noteArg = z
  .string()
  .max(NOTE_MAX)
  .transform((s) => s.replace(/\s+/g, ' ').trim())
  .refine((s) => !/https?:|www\.|[a-z0-9-]+\.(com|in|net|org|io|xyz|co)\b/i.test(s), {
    message: 'the note may not contain links or web addresses',
  })
  // eslint-disable-next-line no-control-regex
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), { message: 'no control characters' });

/** u***@example.com: enough for the model to say where it went, not the address. */
export const maskEmail = (email: string): string => {
  const [user = '', domain = ''] = email.split('@');
  return `${user.slice(0, 1)}***@${domain}`;
};

function render(
  template: NotificationTemplate,
  customer: CustomerRow,
  order: OrderRow,
  refund: RefundRow | undefined,
  reason: string,
): string {
  const hi = `Hi ${customer.name},`;
  switch (template) {
    case 'refund_approved':
      return refund?.kind === 'cancel_and_refund'
        ? `${hi} order ${order.id} has been cancelled and ₹${refund.amount_inr} refunded to your original payment method (5-7 business days).`
        : `${hi} your refund of ₹${refund?.amount_inr} for order ${order.id} has been processed. It will reach your original payment method in 5-7 business days.`;
    case 'refund_rejected':
      return `${hi} we could not approve a refund for order ${order.id}. ${reason}`;
    case 'escalated':
      return `${hi} your request about order ${order.id} is with our support team. We will get back to you within 24 hours.`;
  }
}

/**
 * notify_customer: writes one message to the (mock) email outbox.
 * - The recipient is the customer's address from the database, never an argument.
 * - The body is a fixed template filled by the system; the model adds at most a short note.
 * - The template must match the facts: refund_approved only after a
 *   completed refund, escalated only with an open ticket, refund_rejected
 *   only when the policy says no. The model cannot tell a customer
 *   something the database contradicts.
 * - One message per order and template: a repeated call sends nothing.
 */
export const notifyCustomer: Tool<{
  order_id: string;
  template: NotificationTemplate;
  note?: string | undefined;
}> = {
  name: 'notify_customer',
  args: z
    .object({
      order_id: orderIdArg,
      template: z.enum(NOTIFICATION_TEMPLATES),
      note: noteArg.optional(),
    })
    .strict(),
  async run(ctx, { order_id, template, note }) {
    const id = normalizeOrderId(order_id);
    const order = id && (await refundRepository.orderOf(ctx.db, ctx.customerId, id));
    if (!order) return orderNotFound(id ?? order_id);
    const [customer, refund, ticket, decision] = await Promise.all([
      refundRepository.customer(ctx.db, ctx.customerId),
      refundRepository.refundOf(ctx.db, order.id),
      refundRepository.openTicket(ctx.db, order.id),
      evaluateOrder(ctx.db, order, ctx.now()),
    ]);
    if (!customer) throw new Error('the session customer does not exist');

    const matches =
      template === 'refund_approved'
        ? refund?.status === 'completed'
        : template === 'escalated'
          ? Boolean(ticket)
          : !refund && !decision.eligible && decision.action === 'none';
    if (!matches) {
      return {
        result: {
          ok: false,
          order_id: order.id,
          error: 'template_does_not_match',
          message: {
            refund_approved: 'There is no completed refund for this order to confirm.',
            escalated: 'This order has no open ticket with a support agent.',
            refund_rejected: 'The refund policy does not reject this order.',
          }[template],
        },
        effects: [],
      };
    }

    const cleanNote = note && note.length > 0 ? note : null;
    const body = `${render(template, customer, order, refund, decision.reason)}${cleanNote ? `\n\nNote from Tomato support: ${cleanNote}` : ''}`;
    const sent = await refundRepository.insertNotification(ctx.db, {
      id: ctx.newId(),
      orderId: order.id,
      customerId: ctx.customerId,
      template,
      recipient: customer.email,
      body,
      note: cleanNote,
    });
    return {
      result: {
        ok: true,
        order_id: order.id,
        template,
        channel: 'email',
        recipient: maskEmail(customer.email),
        sent: Boolean(sent),
        ...(!sent && { message: 'This message was already sent for this order.' }),
      },
      effects: [{ kind: 'notification', orderId: order.id, template, sent: Boolean(sent) }],
    };
  },
};
