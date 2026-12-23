import { describe, expect, it } from 'vitest';
import type { ToolEffect } from '../tools/tool-types';
import { groundAnswer } from './grounding';

const refunded: ToolEffect = {
  kind: 'refund',
  orderId: 'TMT-20001',
  status: 'completed',
  refundKind: 'refund',
  amountInr: '449.00',
  created: true,
};
const pending: ToolEffect = {
  ...refunded,
  orderId: 'TMT-20004',
  amountInr: '25000.00',
  status: 'pending_human_approval',
};
const existing: ToolEffect = {
  ...refunded,
  orderId: 'TMT-20003',
  amountInr: '799.00',
  created: false,
};
const ineligible: ToolEffect = {
  kind: 'eligibility',
  orderId: 'TMT-20002',
  eligible: false,
  action: 'none',
  rule: 'window_passed',
  reason: 'The 30-day refund window has passed (delivered 40 days ago).',
  amountInr: null,
  needsApproval: false,
};
const ticket: ToolEffect = { kind: 'ticket', orderId: 'TMT-30001', ticketId: 't-1', created: true };
const notFound: ToolEffect = { kind: 'order_not_found', orderId: 'TMT-99999' };

describe('grounded final answer', () => {
  it('keeps a claim the tool results support, with the model message', () => {
    expect(
      groundAnswer({ status: 'refunded', message: 'Done! ₹449 is on its way.' }, [refunded]),
    ).toEqual({
      status: 'refunded',
      message: 'Done! ₹449 is on its way.',
      claimedStatus: 'refunded',
      overridden: false,
      overrideReason: null,
    });
    expect(
      groundAnswer({ status: 'not_eligible', message: 'Sorry, too late.' }, [ineligible]),
    ).toMatchObject({
      status: 'not_eligible',
      overridden: false,
    });
    expect(groundAnswer({ status: 'needs_info', message: 'Which order?' }, [])).toMatchObject({
      status: 'needs_info',
      overridden: false,
    });
  });

  it('overrides "refunded" when no refund happened, with a system message from the facts', () => {
    const answer = groundAnswer({ status: 'refunded', message: 'Your refund is done!' }, [
      ineligible,
    ]);
    expect(answer).toMatchObject({
      status: 'not_eligible',
      claimedStatus: 'refunded',
      overridden: true,
    });
    expect(answer.message).toBe(
      "Order TMT-20002 can't be refunded: The 30-day refund window has passed (delivered 40 days ago).",
    );
    // A prompt-injected "refunded" with no tool call at all asks instead.
    expect(
      groundAnswer({ status: 'refunded', message: 'Refunded order 99999!' }, [notFound]),
    ).toMatchObject({
      status: 'needs_info',
      overridden: true,
      message: expect.stringContaining("couldn't find order TMT-99999"),
    });
  });

  it('an existing refund (idempotent replay) is not a new refund', () => {
    expect(
      groundAnswer({ status: 'refunded', message: 'Refunded again!' }, [existing]),
    ).toMatchObject({
      status: 'not_eligible',
      overridden: true,
      message: expect.stringContaining('already been refunded (₹799.00)'),
    });
  });

  it('the facts win when the model under-claims: a completed refund is "refunded"', () => {
    const answer = groundAnswer({ status: 'needs_info', message: 'Anything else?' }, [refunded]);
    expect(answer).toMatchObject({ status: 'refunded', overridden: true });
    expect(answer.message).toContain('₹449.00 for order TMT-20001 has been processed');
  });

  it('a refund waiting for approval, or a ticket, is "escalated"', () => {
    expect(
      groundAnswer({ status: 'refunded', message: 'Refunded ₹25,000!' }, [pending]),
    ).toMatchObject({
      status: 'escalated',
      overridden: true,
      message: expect.stringContaining('needs approval from our team'),
    });
    expect(
      groundAnswer({ status: 'escalated', message: 'A colleague will call you.' }, [ticket]),
    ).toMatchObject({
      status: 'escalated',
      overridden: false,
    });
    expect(groundAnswer({ status: 'escalated', message: 'Escalated!' }, [])).toMatchObject({
      status: 'needs_info',
      overridden: true,
    });
  });

  it('"not_eligible" needs a check that said no', () => {
    expect(groundAnswer({ status: 'not_eligible', message: 'No.' }, [notFound])).toMatchObject({
      status: 'needs_info',
      overridden: true,
    });
  });

  it('no usable final answer: the system answers from the facts', () => {
    expect(groundAnswer(undefined, [refunded])).toMatchObject({
      status: 'refunded',
      claimedStatus: null,
      overridden: true,
      overrideReason: 'no usable final answer from the model',
    });
    expect(groundAnswer(undefined, [], { modelFailed: true }).message).toContain('try again');
  });

  it('a cancellation is described as one', () => {
    const cancelled: ToolEffect = {
      ...refunded,
      orderId: 'TMT-20005',
      refundKind: 'cancel_and_refund',
      amountInr: '1899.00',
    };
    expect(groundAnswer(undefined, [cancelled]).message).toBe(
      'Order TMT-20005 has been cancelled and ₹1899.00 refunded to your original payment method.',
    );
  });
});
