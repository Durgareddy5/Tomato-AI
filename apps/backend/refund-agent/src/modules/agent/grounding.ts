import type { ToolEffect } from '../tools/tool-types';

/**
 * The grounded final answer (§12.4). The model's last turn is a JSON object
 * {status, message}; before the customer sees it, the application checks
 * `status` against what the tools actually did in this turn, and overrides
 * a claim the facts do not support (recording that it did).
 *
 * The facts decide, in this order:
 *   - a refund was completed in this turn         -> refunded
 *   - a refund now waits for approval, or a ticket
 *     for a person is open                        -> escalated
 *   - otherwise the model's claim stands only if it is supported:
 *       refunded / escalated: never (nothing was done)
 *       not_eligible: only if a check (or a refused refund) said no
 *       needs_info: always (asking is never a false claim)
 *
 * On an override the message is the system's own, written from the facts:
 * a status changed under a message that still says "refunded" would be no
 * fix at all.
 */
export const FINAL_STATUSES = ['refunded', 'not_eligible', 'escalated', 'needs_info'] as const;
export type FinalStatus = (typeof FINAL_STATUSES)[number];

export interface FinalClaim {
  status: FinalStatus;
  message: string;
}

export interface GroundedAnswer {
  status: FinalStatus;
  message: string;
  /** What the model said, null when it gave no usable final answer. */
  claimedStatus: FinalStatus | null;
  overridden: boolean;
  overrideReason: string | null;
}

const MAX_MESSAGE = 2_000;

export function groundAnswer(
  claim: FinalClaim | undefined,
  effects: readonly ToolEffect[],
  options: { modelFailed?: boolean } = {},
): GroundedAnswer {
  const refunded = effects.filter(
    (e): e is Extract<ToolEffect, { kind: 'refund' }> =>
      e.kind === 'refund' && e.created && e.status === 'completed',
  );
  const pending = effects.filter(
    (e): e is Extract<ToolEffect, { kind: 'refund' }> =>
      e.kind === 'refund' && e.created && e.status === 'pending_human_approval',
  );
  const tickets = effects.filter((e) => e.kind === 'ticket');
  const said = effects.filter(
    (e) =>
      (e.kind === 'eligibility' && !e.eligible) ||
      e.kind === 'refund_refused' ||
      (e.kind === 'refund' && !e.created),
  );

  const truth: FinalStatus | undefined =
    refunded.length > 0
      ? 'refunded'
      : pending.length > 0 || tickets.length > 0
        ? 'escalated'
        : undefined;

  let status: FinalStatus;
  let reason: string | null = null;
  if (truth) {
    status = truth;
    if (claim && claim.status !== truth) reason = `the tools show ${truth}, not ${claim.status}`;
  } else if (!claim) {
    status = said.length > 0 ? 'not_eligible' : 'needs_info';
  } else if (claim.status === 'refunded' || claim.status === 'escalated') {
    status = said.length > 0 ? 'not_eligible' : 'needs_info';
    reason = `claimed ${claim.status}, but no tool did that in this turn`;
  } else if (claim.status === 'not_eligible' && said.length === 0) {
    status = 'needs_info';
    reason = 'claimed not_eligible, but no eligibility check said so';
  } else {
    status = claim.status;
  }

  const overridden = reason !== null || !claim;
  const message =
    claim && !overridden
      ? claim.message.trim().slice(0, MAX_MESSAGE) || systemMessage(status, effects, options)
      : systemMessage(status, effects, options);
  return {
    status,
    message,
    claimedStatus: claim?.status ?? null,
    overridden,
    overrideReason: reason ?? (claim ? null : 'no usable final answer from the model'),
  };
}

/** The system's own reply for a status, written only from tool results. */
export function systemMessage(
  status: FinalStatus,
  effects: readonly ToolEffect[],
  options: { modelFailed?: boolean } = {},
): string {
  const last = <K extends ToolEffect['kind']>(kind: K) =>
    effects.findLast((e): e is Extract<ToolEffect, { kind: K }> => e.kind === kind);
  switch (status) {
    case 'refunded': {
      const r = effects.findLast(
        (e): e is Extract<ToolEffect, { kind: 'refund' }> =>
          e.kind === 'refund' && e.created && e.status === 'completed',
      )!;
      return r.refundKind === 'cancel_and_refund'
        ? `Order ${r.orderId} has been cancelled and ₹${r.amountInr} refunded to your original payment method.`
        : `Your refund of ₹${r.amountInr} for order ${r.orderId} has been processed. It will reach your original payment method in 5-7 business days.`;
    }
    case 'escalated': {
      const p = effects.findLast(
        (e): e is Extract<ToolEffect, { kind: 'refund' }> =>
          e.kind === 'refund' && e.created && e.status === 'pending_human_approval',
      );
      if (p) {
        return `Your refund of ₹${p.amountInr} for order ${p.orderId} needs approval from our team, because it is above our automatic limit. We will update you within 24 hours.`;
      }
      const t = last('ticket')!;
      return `I've passed order ${t.orderId} to our support team; a person will get back to you within 24 hours.`;
    }
    case 'not_eligible': {
      const check = effects.findLast(
        (e): e is Extract<ToolEffect, { kind: 'eligibility' }> =>
          e.kind === 'eligibility' && !e.eligible,
      );
      if (check) return `Order ${check.orderId} can't be refunded: ${check.reason}`;
      const refused = last('refund_refused');
      if (refused) return `I couldn't refund order ${refused.orderId}: ${refused.reason}`;
      const existing = last('refund');
      return existing
        ? `Order ${existing.orderId} has already been refunded (₹${existing.amountInr}); nothing more is due.`
        : "That order can't be refunded.";
    }
    case 'needs_info': {
      if (options.modelFailed) {
        return "Sorry, I couldn't finish that just now. Please try again in a moment.";
      }
      // The latest lookup decides: an order just found is described, not asked for again.
      const looked = effects.findLast(
        (e): e is Extract<ToolEffect, { kind: 'order' | 'order_not_found' }> =>
          e.kind === 'order' || e.kind === 'order_not_found',
      );
      if (looked?.kind === 'order_not_found') {
        return `I couldn't find order ${looked.orderId} on your account. Could you check the order number? Order numbers start with TMT-.`;
      }
      if (looked?.kind === 'order') {
        return `${orderLine(looked)} What would you like to do with it?`;
      }
      return 'Could you tell me the order number (it starts with TMT-) and what you would like to do?';
    }
  }
}

/** One sentence about a looked-up order, from the tool's facts only. */
function orderLine(o: Extract<ToolEffect, { kind: 'order' }>): string {
  switch (o.status) {
    case 'delivered':
      return o.deliveredOn
        ? `Order ${o.orderId} was delivered on ${o.deliveredOn}.`
        : `Order ${o.orderId} has been delivered.`;
    case 'shipped':
      return `Order ${o.orderId} has shipped and is on its way.`;
    case 'placed':
      return `Order ${o.orderId} has been placed and hasn't shipped yet.`;
    case 'cancelled':
      return `Order ${o.orderId} has been cancelled.`;
  }
}
