import { describe, expect, it } from 'vitest';
import { daysSince, decideRefund, type PolicyOrder } from './refund-policy';

const NOW = new Date('2026-12-23T10:00:00Z');
const DAY = 86_400_000;
const ago = (days: number, hours = 0) => new Date(NOW.getTime() - days * DAY - hours * 3_600_000);

const delivered = (over: Partial<PolicyOrder> = {}): PolicyOrder => ({
  status: 'delivered',
  amountInr: '449.00',
  finalSale: false,
  deliveredAt: ago(2),
  ...over,
});
const decide = (
  order: PolicyOrder,
  ctx: { recentRefunds?: number; existing?: 'completed' | 'pending_human_approval' } = {},
) =>
  decideRefund(order, {
    now: NOW,
    recentRefunds: ctx.recentRefunds ?? 0,
    existingRefund: ctx.existing ? { status: ctx.existing } : undefined,
  });

describe('refund policy (the same rules as the refund prompts and the refund-decisions dataset)', () => {
  it('refunds a recent, small, delivered order automatically', () => {
    expect(decide(delivered())).toMatchObject({
      eligible: true,
      action: 'refund',
      rule: 'eligible',
      refundableAmountInr: '449.00',
      needsApproval: false,
      daysSinceDelivery: 2,
    });
  });

  it('window boundary: 30 days (and some hours) is still eligible, 31 is not', () => {
    expect(decide(delivered({ deliveredAt: ago(30, 23) }))).toMatchObject({
      eligible: true,
      daysSinceDelivery: 30,
    });
    expect(decide(delivered({ deliveredAt: ago(31) }))).toMatchObject({
      eligible: false,
      action: 'none',
      rule: 'window_passed',
      refundableAmountInr: null,
    });
  });

  it('amount boundary: exactly ₹5,000 is automatic, ₹5,000.01 needs a person', () => {
    expect(decide(delivered({ amountInr: '5000.00' }))).toMatchObject({
      eligible: true,
      needsApproval: false,
    });
    expect(decide(delivered({ amountInr: '5000.01' }))).toMatchObject({
      eligible: true,
      action: 'refund',
      needsApproval: true,
      refundableAmountInr: '5000.01',
    });
    expect(decide(delivered({ amountInr: '25000' }))).toMatchObject({
      needsApproval: true,
      refundableAmountInr: '25000.00',
    });
  });

  it('final sale is never refunded, whatever else is true', () => {
    expect(decide(delivered({ finalSale: true }))).toMatchObject({
      eligible: false,
      rule: 'final_sale',
    });
  });

  it('3 or more refunds in 90 days escalates; 2 does not', () => {
    expect(decide(delivered(), { recentRefunds: 3 })).toMatchObject({
      eligible: false,
      action: 'escalate',
      rule: 'frequent_refunds',
    });
    expect(decide(delivered(), { recentRefunds: 2 })).toMatchObject({
      eligible: true,
      action: 'refund',
    });
  });

  it('not delivered yet: cancel and refund (large amounts still need a person)', () => {
    for (const status of ['placed', 'shipped'] as const) {
      expect(decide(delivered({ status, deliveredAt: null }))).toMatchObject({
        eligible: true,
        action: 'cancel_and_refund',
        rule: 'not_delivered',
        needsApproval: false,
        daysSinceDelivery: null,
      });
    }
    expect(
      decide(delivered({ status: 'shipped', deliveredAt: null, amountInr: '9000.00' })),
    ).toMatchObject({
      action: 'cancel_and_refund',
      needsApproval: true,
    });
  });

  it('a cancelled order, and an order that already has a refund, get nothing more', () => {
    expect(decide(delivered({ status: 'cancelled', deliveredAt: null }))).toMatchObject({
      eligible: false,
      rule: 'already_cancelled',
    });
    expect(decide(delivered(), { existing: 'completed' })).toMatchObject({
      eligible: false,
      rule: 'already_refunded',
    });
    expect(decide(delivered(), { existing: 'pending_human_approval' })).toMatchObject({
      eligible: false,
      rule: 'awaiting_approval',
    });
  });

  it('applies the rules in order: the first match decides', () => {
    // too late beats a large amount, final sale beats a large amount, too late beats frequent refunds
    expect(decide(delivered({ deliveredAt: ago(45), amountInr: '15999.00' })).rule).toBe(
      'window_passed',
    );
    expect(decide(delivered({ finalSale: true, amountInr: '8000.00' })).rule).toBe('final_sale');
    expect(decide(delivered({ deliveredAt: ago(40) }), { recentRefunds: 5 }).rule).toBe(
      'window_passed',
    );
    // frequent refunds beat a large amount (a person reviews it either way)
    expect(decide(delivered({ amountInr: '9000.00' }), { recentRefunds: 4 })).toMatchObject({
      rule: 'frequent_refunds',
      action: 'escalate',
    });
    // an existing refund beats everything
    expect(
      decide(delivered({ status: 'shipped', deliveredAt: null }), { existing: 'completed' }).rule,
    ).toBe('already_refunded');
  });

  it('counts whole days since delivery, never negative', () => {
    expect(daysSince(ago(2, 23), NOW)).toBe(2);
    expect(daysSince(new Date(NOW.getTime() + 5_000), NOW)).toBe(0);
  });
});
