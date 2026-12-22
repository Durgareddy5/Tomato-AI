/**
 * Incremental Server-Sent Events parser (WHATWG "event stream" format).
 *
 * TCP delivers bytes, not events: one network read can hold half an event, or
 * three events, or split a multi-byte UTF-8 character in two. So we:
 *   1. decode bytes with a streaming TextDecoder (keeps partial characters),
 *   2. buffer text until a full line arrives (\n, \r\n or \r),
 *   3. collect `data:` lines until a blank line ends the event.
 *
 * Only the `data` field matters for chat completions; `event`, `id`, `retry`
 * and comment lines (`: keep-alive`) are ignored.
 */
export class SseParser {
  private readonly decoder = new TextDecoder();
  private buffer = '';
  private dataLines: string[] = [];

  /** Feeds a chunk of bytes; returns the data payloads of completed events. */
  push(bytes: Uint8Array | string): string[] {
    this.buffer += typeof bytes === 'string' ? bytes : this.decoder.decode(bytes, { stream: true });
    return this.drainLines();
  }

  /** Call at end of stream: a final event without a trailing blank line still counts. */
  end(): string[] {
    this.buffer += this.decoder.decode();
    const events = this.drainLines();
    if (this.buffer.length > 0) {
      this.handleLine(this.buffer, events);
      this.buffer = '';
    }
    this.dispatch(events);
    return events;
  }

  private drainLines(): string[] {
    const events: string[] = [];
    let start = 0;
    for (let i = 0; i < this.buffer.length; i++) {
      const ch = this.buffer[i];
      if (ch !== '\n' && ch !== '\r') continue;
      // A lone \r at the very end might be the first half of \r\n: wait for more.
      if (ch === '\r' && i === this.buffer.length - 1) break;
      this.handleLine(this.buffer.slice(start, i), events);
      if (ch === '\r' && this.buffer[i + 1] === '\n') i++;
      start = i + 1;
    }
    this.buffer = this.buffer.slice(start);
    return events;
  }

  private handleLine(line: string, events: string[]): void {
    if (line === '') {
      this.dispatch(events);
      return;
    }
    if (line.startsWith(':')) return; // comment / keep-alive
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    if (field !== 'data') return;
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    this.dataLines.push(value);
  }

  private dispatch(events: string[]): void {
    if (this.dataLines.length === 0) return;
    events.push(this.dataLines.join('\n'));
    this.dataLines = [];
  }
}

/** Terminal sentinel that OpenAI-compatible providers send. */
export const SSE_DONE = '[DONE]';
