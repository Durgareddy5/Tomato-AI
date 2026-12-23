import { z } from 'zod';
import { spanIdSchema, traceIdSchema } from './trace-events';

/**
 * Application spans -> trace worker, over the Redis stream `spans` (§10.2,
 * §12.5). The gateway traces its own requests (the `traces` stream); an
 * application on the platform, such as the refund agent, adds its own
 * steps to the same trace: an agent turn (kind agent) and each tool it ran
 * (kind tool). The gateway's request spans are children of the turn's span
 * (the agent sends `traceparent`), so one trace shows the whole turn:
 * LLM calls and tool calls in order.
 *
 * A stream of its own: spans are a different record (obs.trace_spans) with
 * a different producer, and a bad span can never dead-letter a gateway
 * trace. Like traces, spans may be dropped under pressure (bounded stream):
 * they are observability. The audit that must not be lost is the
 * application's own (refund.agent_actions).
 */
export const SPAN_STREAM = 'spans';
export const SPAN_EVENT_FIELD = 'e';
export const SPAN_EVENT_VERSION = 1;
export const SPAN_KINDS = ['agent', 'tool'] as const;
export const SPAN_STATUSES = ['ok', 'error'] as const;

/** Span attributes: flat, small, JSON-safe values (no nested objects: they are for display). */
const attrValue = z.union([
  z.string().max(500),
  z.number().refine(Number.isFinite, 'a finite number'),
  z.boolean(),
  z.null(),
]);
const MAX_ATTRS = 32;

export const spanEventSchema = z.object({
  v: z.literal(SPAN_EVENT_VERSION),
  traceId: traceIdSchema,
  spanId: spanIdSchema,
  parentSpanId: spanIdSchema.optional(),
  /** The conversation (the gateway's X-Tomato-Session-Id), so a session's spans can be listed. */
  sessionId: z.string().min(1).max(128).optional(),
  teamId: z.uuid().optional(),
  /** When the span started (epoch ms): created_at and the partition key. */
  atMs: z.number().int().positive(),
  /** e.g. agent.turn, tool.initiate_refund */
  name: z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/, 'lowercase letters, digits, _ . -'),
  kind: z.enum(SPAN_KINDS),
  status: z.enum(SPAN_STATUSES),
  durationMs: z.number().nonnegative().refine(Number.isFinite, 'a finite number'),
  attrs: z
    .record(z.string().regex(/^[a-z][a-z0-9_.]{0,63}$/), attrValue)
    .refine((a) => Object.keys(a).length <= MAX_ATTRS, `at most ${MAX_ATTRS} attributes`)
    .default({}),
});

export type SpanEvent = z.infer<typeof spanEventSchema>;
export type SpanEventInput = z.input<typeof spanEventSchema>;

export const encodeSpanEvent = (event: SpanEvent): string => JSON.stringify(event);

/** undefined if the entry is not a valid span (the worker dead-letters it). */
export function parseSpanEvent(raw: string): SpanEvent | undefined {
  try {
    const result = spanEventSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
