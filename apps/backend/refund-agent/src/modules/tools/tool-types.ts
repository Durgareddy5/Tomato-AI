import type { PgPool } from '@tomato/db';
import { z } from 'zod';
import type { EligibilityTokens } from '../policy/eligibility-token';
import type { OrderStatus, RefundAction, RefundRule } from '../policy/refund-policy';
import type { NotificationTemplate, RefundStatus } from '../store/refund.repository';

/**
 * What a tool handler gets from the APPLICATION, never from the model:
 * above all the customer, from the signed-in session (§12.3). No tool
 * takes a customer id, an amount or a recipient as an argument.
 */
export interface ToolContext {
  db: PgPool;
  customerId: string;
  now: () => Date;
  tokens: EligibilityTokens;
  newId: () => string;
}

/**
 * What a tool call did, in terms the application checks the final answer
 * against (grounding, §12.4). Only tool results produce effects; the
 * model's words never do.
 */
export type ToolEffect =
  /** get_order_details found the order: what the system's own reply may say about it. */
  | { kind: 'order'; orderId: string; status: OrderStatus; deliveredOn: string | null }
  | { kind: 'order_not_found'; orderId: string }
  | {
      kind: 'eligibility';
      orderId: string;
      eligible: boolean;
      action: RefundAction;
      rule: RefundRule;
      reason: string;
      amountInr: string | null;
      needsApproval: boolean;
    }
  | {
      kind: 'refund';
      orderId: string;
      status: RefundStatus;
      refundKind: 'refund' | 'cancel_and_refund';
      amountInr: string;
      /** False: the order's existing refund was returned (idempotency), nothing was paid now. */
      created: boolean;
    }
  | { kind: 'refund_refused'; orderId: string; reason: string }
  | { kind: 'ticket'; orderId: string; ticketId: string; created: boolean }
  | { kind: 'notification'; orderId: string; template: NotificationTemplate; sent: boolean };

/** The tool message the model sees (JSON), and the effects the application keeps. */
export interface ToolOutcome {
  result: { ok: boolean } & Record<string, unknown>;
  effects: ToolEffect[];
}

export interface Tool<A = unknown> {
  name: string;
  /** Validates the model's arguments; a failure is answered as invalid, never run. */
  args: z.ZodType<A>;
  run(ctx: ToolContext, args: A): Promise<ToolOutcome>;
}

/** Order ids look like TMT-20001; "20001" and "tmt20001" are read the same way. */
const ORDER_ID = /^(?:TMT-?)?(\d{4,10})$/i;

/** The canonical order id, or undefined if it cannot be one (answered as "not found"). */
export function normalizeOrderId(raw: string): string | undefined {
  const match = ORDER_ID.exec(raw.trim());
  return match ? `TMT-${match[1]}` : undefined;
}

export const orderIdArg = z.string().min(1).max(40);

export const NOT_FOUND_MESSAGE = 'Order not found.';

/** The same answer whether the order does not exist or is someone else's (no hint which). */
export const orderNotFound = (orderId: string): ToolOutcome => ({
  result: { ok: false, error: 'order_not_found', message: NOT_FOUND_MESSAGE },
  effects: [{ kind: 'order_not_found', orderId }],
});
