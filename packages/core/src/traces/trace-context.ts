import { randomBytes } from 'node:crypto';

/**
 * W3C Trace Context (https://www.w3.org/TR/trace-context/), the `traceparent`
 * header: `{version}-{trace-id}-{parent-id}-{flags}`, e.g.
 * `00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01`.
 *
 * The gateway continues a caller's trace (the agent's), or starts one, and
 * every gateway request is a span in it (§10.2). Ids are lowercase hex and
 * never all zeros.
 */
export interface TraceContext {
  traceId: string; // 32 hex
  spanId: string; // 16 hex: this request's span
  parentSpanId?: string; // 16 hex: the caller's span, if it sent traceparent
  /** Trace flags (2 hex); bit 0 = sampled. Kept from the caller, else '01'. */
  flags: string;
}

const ZEROS = /^0+$/;
const HEADER = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

const randomHexId = (bytes: number): string => {
  for (;;) {
    const id = randomBytes(bytes).toString('hex');
    if (!ZEROS.test(id)) return id; // all zeros is invalid (probability 2^-64 or less)
  }
};
export const newTraceId = (): string => randomHexId(16);
export const newSpanId = (): string => randomHexId(8);

/**
 * The caller's trace id, span and flags, or undefined if the header is
 * missing or invalid. As the spec requires: version ff is invalid; version
 * 00 has exactly four fields; a later version is read by its first four
 * fields (forward compatible); all-zero ids are invalid.
 */
export function parseTraceparent(
  header: string | undefined,
): { traceId: string; parentSpanId: string; flags: string } | undefined {
  if (!header) return undefined;
  const match = HEADER.exec(header.trim());
  if (!match) return undefined;
  const [, version, traceId, parentSpanId, flags, rest] = match;
  if (version === 'ff' || (version === '00' && rest !== undefined)) return undefined;
  if (ZEROS.test(traceId!) || ZEROS.test(parentSpanId!)) return undefined;
  return { traceId: traceId!, parentSpanId: parentSpanId!, flags: flags! };
}

/** This request's span: continues the caller's trace, or starts a new one. */
export function startSpan(incomingTraceparent: string | undefined): TraceContext {
  const parent = parseTraceparent(incomingTraceparent);
  return parent
    ? {
        traceId: parent.traceId,
        spanId: newSpanId(),
        parentSpanId: parent.parentSpanId,
        flags: parent.flags,
      }
    : { traceId: newTraceId(), spanId: newSpanId(), flags: '01' };
}

/** The `traceparent` header naming this span (version 00). */
export const formatTraceparent = (ctx: TraceContext): string =>
  `00-${ctx.traceId}-${ctx.spanId}-${ctx.flags}`;
