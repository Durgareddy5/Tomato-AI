import {
  encodeSpanEvent,
  SPAN_EVENT_FIELD,
  SPAN_STREAM,
  spanEventSchema,
  type SpanEventInput,
} from '@tomato/core';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';

/** Where the agent sends its spans (§12.5). */
export interface SpanSink {
  publish(span: SpanEventInput): void;
}

/** Approximate cap of the stream (XADD MAXLEN ~): spans may be trimmed, never block. */
export const SPAN_STREAM_MAX_LEN = 100_000;

/**
 * Spans to the Redis `spans` stream, for the trace worker to write into
 * obs.trace_spans (only the trace worker writes obs, §13.2). Best effort:
 * a span is observability, so a Redis outage drops it (counted, logged)
 * and never fails or slows a customer's turn. What must not be lost is in
 * refund.agent_actions, written by the agent itself.
 */
export class RedisSpanPublisher implements SpanSink {
  private dropped = 0;

  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly stream = SPAN_STREAM,
  ) {}

  publish(span: SpanEventInput): void {
    const parsed = spanEventSchema.safeParse(span);
    if (!parsed.success) {
      // Our bug, not the customer's problem: log it, never send a span the worker would dead-letter.
      this.logger.warn(
        { issues: parsed.error.issues.slice(0, 3), name: span.name },
        'invalid span',
      );
      return;
    }
    this.redis
      .xadd(
        this.stream,
        'MAXLEN',
        '~',
        SPAN_STREAM_MAX_LEN,
        '*',
        SPAN_EVENT_FIELD,
        encodeSpanEvent(parsed.data),
      )
      .catch((error: unknown) => {
        this.dropped += 1;
        this.logger.warn({ err: error, dropped: this.dropped }, 'span dropped: Redis unavailable');
      });
  }

  get droppedCount(): number {
    return this.dropped;
  }
}
