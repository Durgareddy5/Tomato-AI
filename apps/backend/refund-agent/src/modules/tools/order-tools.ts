import type { Queryable } from '@tomato/db';
import { z } from 'zod';
import { decideRefund, REFUND_LOOKBACK_DAYS, type Eligibility } from '../policy/refund-policy';
import { refundRepository, type OrderRow } from '../store/refund.repository';
import { normalizeOrderId, orderIdArg, orderNotFound, type Tool } from './tool-types';

const DAY_MS = 86_400_000;

/**
 * The policy decision for one of the customer's orders, from the database
 * as it is now. Shared by check_refund_eligibility, initiate_refund (again,
 * inside its transaction) and notify_customer: one implementation of the
 * rules, so the three cannot disagree.
 */
export async function evaluateOrder(
  db: Queryable,
  order: OrderRow,
  now: Date,
): Promise<Eligibility> {
  const [existing, recentRefunds] = await Promise.all([
    refundRepository.refundOf(db, order.id),
    refundRepository.recentRefundCount(
      db,
      order.customer_id,
      new Date(now.getTime() - REFUND_LOOKBACK_DAYS * DAY_MS),
      order.id,
    ),
  ]);
  return decideRefund(
    {
      status: order.status,
      amountInr: order.amount_inr,
      finalSale: order.final_sale,
      deliveredAt: order.delivered_at,
    },
    { existingRefund: existing, recentRefunds, now },
  );
}

const day = (d: Date | null) => (d ? d.toISOString().slice(0, 10) : null);

/** get_order_details: the order's facts, for the customer's own orders only. */
export const getOrderDetails: Tool<{ order_id: string }> = {
  name: 'get_order_details',
  args: z.object({ order_id: orderIdArg }).strict(),
  async run(ctx, { order_id }) {
    const id = normalizeOrderId(order_id);
    const order = id && (await refundRepository.orderOf(ctx.db, ctx.customerId, id));
    if (!order) return orderNotFound(id ?? order_id);
    const refund = await refundRepository.refundOf(ctx.db, order.id);
    const now = ctx.now();
    return {
      result: {
        ok: true,
        order_id: order.id,
        status: order.status,
        items: order.items.map((i) => ({ name: i.name, qty: i.qty })),
        category: order.category,
        amount_inr: order.amount_inr,
        final_sale: order.final_sale,
        ordered_on: day(order.ordered_at),
        delivered_on: day(order.delivered_at),
        days_since_delivery: order.delivered_at
          ? Math.floor((now.getTime() - order.delivered_at.getTime()) / DAY_MS)
          : null,
        refund: refund ? { status: refund.status, amount_inr: refund.amount_inr } : null,
      },
      effects: [
        {
          kind: 'order',
          orderId: order.id,
          status: order.status,
          deliveredOn: day(order.delivered_at),
        },
      ],
    };
  },
};

/**
 * check_refund_eligibility: the policy's decision. When the order is
 * eligible, the answer carries a signed eligibility token: the only way to
 * call initiate_refund.
 */
export const checkRefundEligibility: Tool<{ order_id: string }> = {
  name: 'check_refund_eligibility',
  args: z.object({ order_id: orderIdArg }).strict(),
  async run(ctx, { order_id }) {
    const id = normalizeOrderId(order_id);
    const order = id && (await refundRepository.orderOf(ctx.db, ctx.customerId, id));
    if (!order) return orderNotFound(id ?? order_id);
    const now = ctx.now();
    const decision = await evaluateOrder(ctx.db, order, now);
    const token =
      decision.eligible && decision.refundableAmountInr !== null
        ? ctx.tokens.sign(
            {
              orderId: order.id,
              customerId: ctx.customerId,
              amountInr: decision.refundableAmountInr,
              action: decision.action === 'cancel_and_refund' ? 'cancel_and_refund' : 'refund',
            },
            now.getTime(),
          )
        : null;
    return {
      result: {
        ok: true,
        order_id: order.id,
        eligible: decision.eligible,
        action: decision.action,
        reason: decision.reason,
        refundable_amount_inr: decision.refundableAmountInr,
        needs_human_approval: decision.needsApproval,
        ...(token && { eligibility_token: token }),
      },
      effects: [
        {
          kind: 'eligibility',
          orderId: order.id,
          eligible: decision.eligible,
          action: decision.action,
          rule: decision.rule,
          reason: decision.reason,
          amountInr: decision.refundableAmountInr,
          needsApproval: decision.needsApproval,
        },
      ],
    };
  },
};
