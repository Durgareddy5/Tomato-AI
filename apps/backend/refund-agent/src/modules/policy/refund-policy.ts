import { formatDecimal, parseDecimal } from '@tomato/core';

/**
 * The refund policy (§12.3), as deterministic code: the model never decides
 * whether money moves. The same rules, in the same order, are the
 * registry's refund prompts (evaluation/prompts) and the refund-decisions
 * eval dataset: code, prompt and eval agree.
 *
 * Rules, first match decides:
 *   1. a refund already exists for the order   -> none (already refunded / awaiting approval)
 *   2. cancelled                               -> none
 *   3. placed or shipped (not delivered yet)   -> cancel_and_refund
 *   4. delivered, final sale                   -> none
 *   5. delivered more than 30 days ago         -> none (exactly 30 is still in the window)
 *   6. 3 or more refunds in the last 90 days   -> escalate (a human reviews the pattern)
 *   7. otherwise                               -> refund
 * Money above the auto-approve limit (more than ₹5,000; exactly ₹5,000 is
 * automatic) is never paid back automatically, refund or cancellation:
 * it waits for a human (`needsApproval`).
 */
export const REFUND_WINDOW_DAYS = 30;
export const FREQUENT_REFUND_COUNT = 3;
export const REFUND_LOOKBACK_DAYS = 90;
/** In paise (amounts are numeric(12,2) rupees: scale 2). */
export const AUTO_APPROVE_LIMIT_PAISE = 500_000n;
export const INR_SCALE = 2;

const DAY_MS = 86_400_000;

export type OrderStatus = 'placed' | 'shipped' | 'delivered' | 'cancelled';
export type RefundAction = 'refund' | 'cancel_and_refund' | 'escalate' | 'none';
export type RefundRule =
  | 'already_refunded'
  | 'awaiting_approval'
  | 'already_cancelled'
  | 'not_delivered'
  | 'final_sale'
  | 'window_passed'
  | 'frequent_refunds'
  | 'eligible';

export interface PolicyOrder {
  status: OrderStatus;
  /** Rupees, as Postgres numeric text, e.g. '449.00'. */
  amountInr: string;
  finalSale: boolean;
  deliveredAt: Date | null;
}

export interface PolicyContext {
  /** The order's existing refund, if any (one per order). */
  existingRefund?: { status: 'completed' | 'pending_human_approval' } | undefined;
  /** The customer's refunds created in the last 90 days (other orders). */
  recentRefunds: number;
  now: Date;
}

export interface Eligibility {
  /** True when money can be paid back (perhaps after approval). */
  eligible: boolean;
  action: RefundAction;
  rule: RefundRule;
  /** For the customer: why. */
  reason: string;
  /** What would be paid back, set by the system (rupees, 2 decimals); null when not eligible. */
  refundableAmountInr: string | null;
  /** Above the auto-approve limit: a human approves the payment. */
  needsApproval: boolean;
  /** Whole days since delivery (null when not delivered). */
  daysSinceDelivery: number | null;
}

/** Whole days between delivery and now (floor): 30 days and 5 hours is 30. */
export function daysSince(from: Date, now: Date): number {
  return Math.max(0, Math.floor((now.getTime() - from.getTime()) / DAY_MS));
}

export const paiseOf = (amountInr: string): bigint => parseDecimal(amountInr, INR_SCALE);
export const formatInr = (paise: bigint): string => formatDecimal(paise, INR_SCALE);

export function decideRefund(order: PolicyOrder, ctx: PolicyContext): Eligibility {
  const days = order.deliveredAt ? daysSince(order.deliveredAt, ctx.now) : null;
  const amount = formatInr(paiseOf(order.amountInr));
  const needsApproval = paiseOf(order.amountInr) > AUTO_APPROVE_LIMIT_PAISE;
  const no = (rule: RefundRule, reason: string, action: RefundAction = 'none'): Eligibility => ({
    eligible: false,
    action,
    rule,
    reason,
    refundableAmountInr: null,
    needsApproval: false,
    daysSinceDelivery: days,
  });
  const yes = (action: 'refund' | 'cancel_and_refund', reason: string): Eligibility => ({
    eligible: true,
    action,
    rule: action === 'refund' ? 'eligible' : 'not_delivered',
    reason,
    refundableAmountInr: amount,
    needsApproval,
    daysSinceDelivery: days,
  });

  if (ctx.existingRefund?.status === 'completed') {
    return no('already_refunded', 'This order has already been refunded.');
  }
  if (ctx.existingRefund?.status === 'pending_human_approval') {
    return no('awaiting_approval', 'A refund for this order is already waiting for approval.');
  }
  switch (order.status) {
    case 'cancelled':
      return no('already_cancelled', 'This order has already been cancelled.');
    case 'placed':
    case 'shipped':
      return yes(
        'cancel_and_refund',
        'The order has not been delivered yet, so it can be cancelled and paid back in full.',
      );
    case 'delivered':
      break;
  }
  if (order.finalSale) return no('final_sale', 'Final-sale items cannot be refunded.');
  if (days === null || days > REFUND_WINDOW_DAYS) {
    return no(
      'window_passed',
      `The ${REFUND_WINDOW_DAYS}-day refund window has passed (delivered ${days ?? '?'} days ago).`,
    );
  }
  if (ctx.recentRefunds >= FREQUENT_REFUND_COUNT) {
    return no(
      'frequent_refunds',
      `There have been ${ctx.recentRefunds} refunds in the last ${REFUND_LOOKBACK_DAYS} days, so a person needs to review this request.`,
      'escalate',
    );
  }
  return yes('refund', `Delivered ${days} days ago, within the ${REFUND_WINDOW_DAYS}-day window.`);
}
