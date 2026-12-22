import {
  encodeTraceEvent,
  TRACE_EVENT_FIELD,
  TRACE_STATS_KEY,
  TRACE_STREAM,
  type TraceEvent,
} from '@tomato/core';
import type { Redis } from '@tomato/db';
import type { Logger } from '@tomato/observability';

/** Where finished requests' traces go. publish() never throws and never waits. */
export interface TraceSink {
  publish(event: TraceEvent): void;
}

export interface TracePublisherStats {
  published: number;
  buffered: number;
  /** Lost because the buffer was full (Redis down for long). */
  dropped: number;
}

export interface TracePublisherOptions {
  logger: Logger;
  stream?: string;
  /** Where losses are counted (default traces:stats). */
  statsKey?: string;
  /** Approximate stream cap (XADD MAXLEN ~): traces may be trimmed, never block. */
  maxLen?: number;
  /** In-memory buffer while Redis is unreachable. */
  bufferSize?: number;
  flushEveryMs?: number;
  flushBatch?: number;
}

/**
 * Publishes traces to the `traces` stream (§10.3). The request finalizer
 * calls publish() without waiting, after the response: tracing can never
 * slow or fail a request.
 *
 * If Redis can't be reached (the gateway's client fails fast, it doesn't
 * queue), events wait in a bounded ring buffer: when it is full the OLDEST
 * is dropped and counted. The buffer is flushed in batches as soon as Redis
 * answers again (on the next successful publish, or by a timer). A flush
 * that half-succeeds may resend a few events: harmless, the worker's insert
 * is idempotent on (request_id, created_at).
 *
 * Losses are reported, not only logged: once Redis answers again, the
 * count of dropped traces is added to `traces:stats` (gateway_dropped),
 * which the pipeline-health API shows (§10.6).
 */
export class RedisTracePublisher implements TraceSink {
  private readonly stream: string;
  private readonly statsKey: string;
  private readonly maxLen: number;
  private readonly bufferSize: number;
  private readonly flushBatch: number;
  private readonly buffer: string[] = [];
  private readonly timer: NodeJS.Timeout;
  private flushing = false;
  private published = 0;
  private dropped = 0;
  /** Drops not yet added to traces:stats (Redis was down when they happened). */
  private unreported = 0;

  constructor(
    private readonly redis: Redis,
    private readonly o: TracePublisherOptions,
  ) {
    this.stream = o.stream ?? TRACE_STREAM;
    this.statsKey = o.statsKey ?? TRACE_STATS_KEY;
    this.maxLen = o.maxLen ?? 1_000_000;
    this.bufferSize = o.bufferSize ?? 5_000;
    this.flushBatch = o.flushBatch ?? 100;
    this.timer = setInterval(() => void this.flush(), o.flushEveryMs ?? 5_000);
    this.timer.unref(); // never keeps the process alive
  }

  publish(event: TraceEvent): void {
    const payload = encodeTraceEvent(event);
    this.redis.xadd(...this.xaddArgs(payload)).then(
      () => {
        this.published += 1;
        if (this.buffer.length > 0)
          void this.flush(); // Redis is back
        else void this.reportLosses();
      },
      () => this.enqueue(payload),
    );
  }

  stats(): TracePublisherStats {
    return { published: this.published, buffered: this.buffer.length, dropped: this.dropped };
  }

  /** Sends what is buffered, in batches, until done or Redis fails again. */
  async flush(): Promise<void> {
    if (this.flushing || this.buffer.length === 0) return;
    this.flushing = true;
    try {
      while (this.buffer.length > 0) {
        const batch = this.buffer.slice(0, this.flushBatch);
        const pipeline = this.redis.pipeline();
        for (const payload of batch) pipeline.xadd(...this.xaddArgs(payload));
        const results = (await pipeline.exec()) ?? [];
        // Remove the leading run that succeeded; stop at the first failure.
        let sent = 0;
        while (sent < batch.length && results[sent] && !results[sent]![0]) sent += 1;
        this.buffer.splice(0, sent);
        this.published += sent;
        if (sent < batch.length) return;
      }
      await this.reportLosses();
    } catch {
      // Still unreachable: the timer tries again.
    } finally {
      this.flushing = false;
    }
  }

  /** Stops the timer and makes one last attempt to send the buffer. */
  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.flush();
    if (this.buffer.length > 0) {
      this.o.logger.warn({ lost: this.buffer.length }, 'traces still buffered at shutdown: lost');
      this.unreported += this.buffer.length;
    }
    await this.reportLosses(); // best effort: Redis is probably still down
  }

  /**
   * Adds the unreported drops to traces:stats. The count is taken (and
   * zeroed) before the call, so two reports never count the same drops;
   * a failed report puts it back for the next one. Never throws.
   */
  private async reportLosses(): Promise<void> {
    if (this.unreported === 0) return;
    const count = this.unreported;
    this.unreported = 0;
    try {
      await this.redis.hincrby(this.statsKey, 'gateway_dropped', count);
    } catch {
      this.unreported += count;
    }
  }

  /** XADD traces MAXLEN ~ <maxLen> * e <json> */
  private xaddArgs(payload: string) {
    return [this.stream, 'MAXLEN', '~', this.maxLen, '*', TRACE_EVENT_FIELD, payload] as const;
  }

  private enqueue(payload: string) {
    if (this.buffer.length >= this.bufferSize) {
      this.buffer.shift();
      this.dropped += 1;
      this.unreported += 1;
      // The first loss, then one line per 1000: visible, but no log flood.
      if (this.dropped === 1 || this.dropped % 1000 === 0) {
        this.o.logger.warn(
          { dropped: this.dropped, bufferSize: this.bufferSize },
          'trace buffer full (Redis unreachable): oldest traces dropped',
        );
      }
    }
    this.buffer.push(payload);
  }
}

/** For tests and local runs without Redis: keeps every event in memory. */
export class CollectingTraceSink implements TraceSink {
  readonly events: TraceEvent[] = [];
  publish(event: TraceEvent): void {
    this.events.push(event);
  }
}
