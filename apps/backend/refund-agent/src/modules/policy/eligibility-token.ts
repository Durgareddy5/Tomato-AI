import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * The eligibility token (§12.3): proof that check_refund_eligibility said
 * yes, for THIS order, THIS customer and THIS amount, a few minutes ago.
 * initiate_refund requires it, so the model cannot skip the check, and it
 * cannot forge or alter one (it has no secret): a changed order id,
 * customer or amount breaks the signature.
 *
 * The token is not the authority, only a guard rail: initiate_refund
 * evaluates the policy again inside its transaction, and pays the amount
 * computed there, never one taken from the token or from the model.
 *
 *   v1.<base64url(JSON payload)>.<base64url(HMAC-SHA-256 of "v1.<payload>")>
 */
export const ELIGIBILITY_TOKEN_TTL_MS = 15 * 60_000;
const VERSION = 'v1';

const payloadSchema = z
  .object({
    o: z.string().min(1).max(32), // order id
    c: z.uuid(), // customer id
    a: z.string().regex(/^\d{1,10}\.\d{2}$/), // refundable amount, rupees
    k: z.enum(['refund', 'cancel_and_refund']), // action
    x: z.number().int().positive(), // expiry, epoch ms
  })
  .strict();

export interface EligibilityClaim {
  orderId: string;
  customerId: string;
  amountInr: string;
  action: 'refund' | 'cancel_and_refund';
}

export type TokenCheck =
  | { ok: true; claim: EligibilityClaim }
  | { ok: false; reason: 'malformed' | 'bad_signature' | 'expired' };

export class EligibilityTokens {
  private readonly key: Buffer;

  constructor(
    secret: string,
    private readonly ttlMs = ELIGIBILITY_TOKEN_TTL_MS,
  ) {
    if (secret.length < 32) throw new Error('eligibility token secret: at least 32 characters');
    // A key of its own (domain separation): the same secret signs nothing else.
    this.key = createHmac('sha256', secret).update('refund-agent/eligibility-token').digest();
  }

  sign(claim: EligibilityClaim, nowMs: number): string {
    const payload = Buffer.from(
      JSON.stringify({
        o: claim.orderId,
        c: claim.customerId,
        a: claim.amountInr,
        k: claim.action,
        x: nowMs + this.ttlMs,
      }),
    ).toString('base64url');
    return `${VERSION}.${payload}.${this.mac(payload)}`;
  }

  verify(token: string, nowMs: number): TokenCheck {
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== VERSION || !parts[1] || !parts[2]) {
      return { ok: false, reason: 'malformed' };
    }
    const [, payload, mac] = parts as [string, string, string];
    const expected = Buffer.from(this.mac(payload), 'base64url');
    const given = Buffer.from(mac, 'base64url');
    // Constant time: how many bytes matched must not show in the timing.
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
      return { ok: false, reason: 'bad_signature' };
    }
    let parsed;
    try {
      parsed = payloadSchema.safeParse(JSON.parse(Buffer.from(payload, 'base64url').toString()));
    } catch {
      return { ok: false, reason: 'malformed' };
    }
    if (!parsed.success) return { ok: false, reason: 'malformed' };
    if (parsed.data.x <= nowMs) return { ok: false, reason: 'expired' };
    return {
      ok: true,
      claim: {
        orderId: parsed.data.o,
        customerId: parsed.data.c,
        amountInr: parsed.data.a,
        action: parsed.data.k,
      },
    };
  }

  private mac(payload: string): string {
    return createHmac('sha256', this.key).update(`${VERSION}.${payload}`).digest('base64url');
  }
}
