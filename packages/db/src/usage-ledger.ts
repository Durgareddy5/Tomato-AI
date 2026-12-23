import {
  formatDecimal,
  MICRO_INR_SCALE,
  newId,
  type UsageCharge,
  type UsageEvent,
} from '@tomato/core';
import type { Queryable } from './postgres';

/**
 * Writes one usage event (§7.2) to `platform.usage_reservations` and the
 * append-only `platform.usage_ledger`. Used by the trace-worker's ledger
 * writer (from the `usage` stream) and by the gateway when Redis is down.
 *
 * Every statement is idempotent AND order-independent: the stream is
 * at-least-once, and a crashed worker's entries are reclaimed later, so an
 * event can arrive twice or after a newer one. Whatever the order, the rows
 * end the same:
 * - a request is charged at most once: the ledger's unique (request_id, kind)
 *   index turns a repeated charge into a no-op;
 * - a reservation's status only moves forward: held -> expired ->
 *   settled/released, never back (a late reserve or expire cannot undo a
 *   settle). A row created first by a settle or expire gets its amounts
 *   when the reserve arrives;
 * - created_at is the earliest time known, so it ends as the request's
 *   admission time (carried by the settle) whatever the order.
 * Known limit: if two reserves of one request (a fallback) arrive in reverse
 * order, the row keeps the older amount. It is an audit figure only: money
 * is in the ledger, and the live budget is in Redis.
 */
export async function writeUsageEvent(db: Queryable, event: UsageEvent): Promise<void> {
  switch (event.type) {
    case 'reserve':
      await db.query(
        `INSERT INTO platform.usage_reservations
           (request_id, team_id, key_id, reserved_inr, reserved_tokens, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'held', $6)
         ON CONFLICT (request_id) DO UPDATE
           SET key_id          = coalesce(usage_reservations.key_id, EXCLUDED.key_id),
               reserved_inr    = EXCLUDED.reserved_inr,
               reserved_tokens = EXCLUDED.reserved_tokens,
               created_at      = least(usage_reservations.created_at, EXCLUDED.created_at)`,
        [
          event.requestId,
          event.teamId,
          event.keyId,
          microToInr(event.microInr),
          event.tokens,
          new Date(event.atMs),
        ],
      );
      return;

    case 'expire':
      await db.query(
        `INSERT INTO platform.usage_reservations
           (request_id, team_id, reserved_inr, reserved_tokens, status, created_at)
         VALUES ($1, $2, 0, 0, 'expired', $3)
         ON CONFLICT (request_id) DO UPDATE
           SET status = 'expired'
           WHERE usage_reservations.status = 'held'`,
        [event.requestId, event.teamId, new Date(event.atMs)],
      );
      return;

    case 'settle': {
      if (event.reserved) {
        await db.query(
          `INSERT INTO platform.usage_reservations
             (request_id, team_id, key_id, reserved_inr, reserved_tokens, status, created_at, settled_at)
           VALUES ($1, $2, $3, 0, 0, $4, $5, $6)
           ON CONFLICT (request_id) DO UPDATE
             SET status     = EXCLUDED.status,
                 settled_at = EXCLUDED.settled_at,
                 key_id     = coalesce(usage_reservations.key_id, EXCLUDED.key_id),
                 created_at = least(usage_reservations.created_at, EXCLUDED.created_at)
             WHERE usage_reservations.status IN ('held', 'expired')`,
          [
            event.requestId,
            event.teamId,
            event.keyId,
            event.charge ? 'settled' : 'released',
            new Date(event.requestAtMs),
            new Date(event.atMs),
          ],
        );
      }
      // created_at = admission time: the charge belongs to the period it was admitted in.
      const at = new Date(event.requestAtMs);
      if (event.charge) await insertCharge(db, event, 'charge', event.charge, at);
      if (event.embedding) await insertCharge(db, event, 'embedding', event.embedding, at);
      return;
    }
  }
}

/**
 * The platform's charge for a shadow call (§11.3): kind `shadow`, no team
 * and no key, so it never counts against a team's budget. Same request id
 * as the served request; a repeat changes nothing.
 */
export async function writeShadowCharge(
  db: Queryable,
  requestId: string,
  charge: UsageCharge,
  at: Date,
): Promise<void> {
  await insertCharge(db, { requestId, teamId: null, keyId: null }, 'shadow', charge, at);
}

/** One ledger row; a second insert of the same (request, kind) changes nothing. */
async function insertCharge(
  db: Queryable,
  event: { requestId: string; teamId: string | null; keyId: string | null },
  kind: 'charge' | 'embedding' | 'shadow',
  c: UsageCharge,
  at: Date,
): Promise<void> {
  await db.query(
    `INSERT INTO platform.usage_ledger
       (id, request_id, team_id, key_id, kind, provider, model, pricing_id, usd_inr_rate,
        prompt_tokens, cached_tokens, completion_tokens, reasoning_tokens,
        cost_usd, cost_inr, usage_estimated, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
     ON CONFLICT (request_id, kind) WHERE kind <> 'adjustment' DO NOTHING`,
    [
      newId(),
      event.requestId,
      event.teamId,
      event.keyId,
      kind,
      c.provider,
      c.model,
      c.pricingId,
      c.usdInrRate,
      c.promptTokens,
      c.cachedTokens,
      c.completionTokens,
      c.reasoningTokens,
      c.costUsd,
      c.costInr,
      c.estimated,
      at,
    ],
  );
}

/** Micro-rupees (an integer string) -> exact rupees, e.g. '2669' -> '0.002669'. */
const microToInr = (micro: string) => formatDecimal(BigInt(micro), MICRO_INR_SCALE);

/**
 * Whether a database error is about the data itself (bad value, broken
 * constraint, e.g. an unknown pricing_id), so retrying can never succeed:
 * SQLSTATE class 22 (data exception) or 23 (integrity constraint violation).
 * Anything else (connection lost, timeout) is worth retrying.
 */
export function isPermanentDataError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && (code.startsWith('22') || code.startsWith('23'));
}
