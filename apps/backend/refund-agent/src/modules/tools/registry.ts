import { checkRefundEligibility, getOrderDetails } from './order-tools';
import {
  escalateToHuman,
  initiateRefund,
  NOTIFICATION_TEMPLATES,
  notifyCustomer,
} from './refund-tools';
import type { Tool } from './tool-types';

/**
 * The tool registry (§12.2): each tool is a JSON-schema definition (what the
 * model is offered) plus a handler with its own validation (what actually
 * runs). The definitions are offered through the prompt registry: the
 * `refund-agent` prompt's config carries them (evaluation/prompts/
 * refund-agent.json), and a test keeps the two identical. A promoted
 * prompt version that offers a tool not listed here gets "unknown tool":
 * only code adds a capability.
 */
export const TOOLS: ReadonlyMap<string, Tool<unknown>> = new Map(
  (
    [
      getOrderDetails,
      checkRefundEligibility,
      initiateRefund,
      notifyCustomer,
      escalateToHuman,
    ] as Tool<unknown>[]
  ).map((t) => [t.name, t]),
);

const orderId = {
  type: 'string',
  description: 'The order id exactly as the customer gave it (order ids start with TMT-)',
} as const;

export const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'get_order_details',
      description:
        "Looks up one of the signed-in customer's orders: status, items, amount, delivery date, final-sale flag and any refund.",
      parameters: {
        type: 'object',
        properties: { order_id: orderId },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'check_refund_eligibility',
      description:
        'Applies the refund policy to an order. Returns eligible, action (refund, cancel_and_refund, escalate or none), the reason, the refundable amount and, when eligible, an eligibility_token for initiate_refund.',
      parameters: {
        type: 'object',
        properties: { order_id: orderId },
        required: ['order_id'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'initiate_refund',
      description:
        'Refunds (or cancels and refunds) an eligible order. Needs the eligibility_token from check_refund_eligibility. The amount is set by the system. Large refunds wait for human approval.',
      parameters: {
        type: 'object',
        properties: {
          order_id: orderId,
          eligibility_token: {
            type: 'string',
            description: 'The eligibility_token returned by check_refund_eligibility',
          },
        },
        required: ['order_id', 'eligibility_token'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'notify_customer',
      description:
        "Emails the customer a fixed message about an order: refund_approved after a completed refund, refund_rejected when the policy says no, escalated when a person is reviewing it. The address comes from the customer's account.",
      parameters: {
        type: 'object',
        properties: {
          order_id: orderId,
          template: { type: 'string', enum: [...NOTIFICATION_TEMPLATES] },
          note: {
            type: 'string',
            description:
              'Optional short personal note (plain text, at most 300 characters, no links)',
          },
        },
        required: ['order_id', 'template'],
        additionalProperties: false,
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'escalate_to_human',
      description:
        'Hands an order to a support agent (a ticket). Use it when eligibility says escalate, or when the customer asks for a person.',
      parameters: {
        type: 'object',
        properties: {
          order_id: orderId,
          reason: { type: 'string', description: 'Why a person should look at it (one sentence)' },
        },
        required: ['order_id', 'reason'],
        additionalProperties: false,
      },
    },
  },
] as const;
