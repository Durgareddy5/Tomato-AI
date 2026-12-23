/**
 * Server-Sent Events from a POST response. (EventSource can only GET, and
 * a chat message is a POST.) The format: blocks separated by a blank
 * line; `event:` names the event, `data:` lines carry it; lines starting
 * with ":" are comments (keep-alives).
 */
export interface SseEvent {
  event: string;
  data: string;
}

/** Parses complete blocks out of `buffer`; returns them and what is left (an incomplete block). */
export function parseSseChunk(buffer: string): { events: SseEvent[]; rest: string } {
  const events: SseEvent[] = [];
  const normalized = buffer.replace(/\r\n/g, '\n');
  const blocks = normalized.split('\n\n');
  const rest = blocks.pop() ?? '';
  for (const block of blocks) {
    let event = 'message';
    const data: string[] = [];
    for (const line of block.split('\n')) {
      if (line === '' || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      const value = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (data.length > 0) events.push({ event, data: data.join('\n') });
  }
  return { events, rest };
}

/** Reads a streamed response body to its end, calling `onEvent` for each event as it arrives. */
export async function readSse(body: ReadableStream<Uint8Array>, onEvent: (e: SseEvent) => void) {
  const reader = body.getReader();
  // stream: true keeps a multi-byte character split across chunks (₹) intact.
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const parsed = parseSseChunk(buffer + decoder.decode(value, { stream: true }));
    buffer = parsed.rest;
    parsed.events.forEach(onEvent);
  }
  // A final block without its trailing blank line.
  parseSseChunk(`${buffer}${decoder.decode()}\n\n`).events.forEach(onEvent);
}
