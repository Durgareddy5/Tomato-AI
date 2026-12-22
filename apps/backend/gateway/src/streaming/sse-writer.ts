import type { OpenAIErrorBody } from '@tomato/core';
import type { Response } from 'express';

export interface SseWriterOptions {
  /** Comment line sent while the model is silent, so proxies keep the connection. */
  heartbeatMs?: number;
  headers?: Record<string, string>;
}

/**
 * Writes an OpenAI-style SSE stream to the client (§5.1).
 *
 * - Headers are sent only by `start()`. The caller calls it after the first
 *   real chunk arrived, so a provider failing before that still gets a normal
 *   JSON error (and, from Phase 3, a silent fallback).
 * - `flushHeaders()` + `setNoDelay()` send bytes immediately (no Nagle delay,
 *   no buffering); `X-Accel-Buffering: no` and `no-transform` stop proxies and
 *   compression from holding chunks back.
 * - Backpressure: when the socket buffer is full, `write()` returns false and
 *   we wait for `drain` before pulling more from the provider. A slow client
 *   therefore slows the upstream read instead of growing our memory.
 * - Errors after the stream started are sent as an `{"error": …}` event, which
 *   the OpenAI SDKs raise as an APIError, and the stream is closed cleanly.
 */
export class SseWriter {
  private heartbeat: NodeJS.Timeout | undefined;
  private started = false;

  constructor(
    private readonly res: Response,
    private readonly options: SseWriterOptions = {},
  ) {}

  get isStarted(): boolean {
    return this.started;
  }

  /** True when the client is gone or the response already ended. */
  get closed(): boolean {
    return this.res.destroyed || this.res.writableEnded;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.res.status(200);
    this.res.set({
      ...this.options.headers,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    this.res.flushHeaders();
    this.res.socket?.setNoDelay(true);

    const every = this.options.heartbeatMs ?? 15_000;
    this.heartbeat = setInterval(() => {
      if (!this.closed) this.res.write(': ping\n\n');
    }, every);
    this.heartbeat.unref();
    this.res.once('close', () => this.stopHeartbeat());
  }

  /** Sends one `data:` event; resolves when it is safe to write more. */
  async send(payload: unknown): Promise<void> {
    if (this.closed) return;
    const ok = this.res.write(`data: ${JSON.stringify(payload)}\n\n`);
    if (!ok) await this.waitForDrain();
  }

  async error(body: OpenAIErrorBody): Promise<void> {
    await this.send(body);
    this.end();
  }

  /** Sends the OpenAI terminator and closes the response. */
  done(): void {
    if (this.closed) return;
    this.res.write('data: [DONE]\n\n');
    this.end();
  }

  end(): void {
    this.stopHeartbeat();
    if (!this.closed) this.res.end();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  /** Resolves on `drain`, or on `close` so a vanished client never hangs us. */
  private waitForDrain(): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        this.res.off('drain', done);
        this.res.off('close', done);
        resolve();
      };
      this.res.on('drain', done);
      this.res.on('close', done);
    });
  }
}
